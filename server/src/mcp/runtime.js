import { McpClient, McpError, parseResult } from './client.js';
import { activeServers, headersOf } from './store.js';
import { sha256 } from '../crypto.js';

const MAX_TOOLS_PER_SERVER = 50, MAX_TOOLS = 100, MAX_SCHEMA = 20_000, DISCOVER_MS = 8000, CALL_MS = 60_000;
export const MCP_PREFIX = 'mcp__';
const slug = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');

export const clientFor = (row, deps = {}) => new McpClient({ url: row.url, headers: headersOf(row), allowPrivate: !!row.allow_private && row.scope === 'tenant', ...deps });

// Tool trust (OWASP "Tool Security and Least Privilege"):
//  - A server's own readOnlyHint is NOT trusted. Anything can claim to be read-only.
//  - Organization (tenant) servers: a tool is offered only if an administrator has approved its exact definition (see toolHash) and
//    chosen its policy ("read" or "write"). A tool whose definition later changes is not offered until it is approved again.
//  - Personal servers: every tool counts as "write": hidden in Plan mode, and every call in Act mode needs the user's approval.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
export const toolHash = (t) => sha256(JSON.stringify(canon({ name: t.name, title: t.title ?? null, description: t.description ?? null, inputSchema: t.inputSchema ?? null, annotations: t.annotations ?? null })));
export const parsePins = (row) => { try { return JSON.parse(row?.tool_pins || '{}') || {}; } catch { return {}; } };

// The policy a tool may run under, or null when it is not approved (and so not offered at all).
export function policyFor(row, tool) {
  if (row.scope !== 'tenant') return 'write';
  const pin = parsePins(row)[tool.name];
  return pin && pin.hash === toolHash(tool) && (pin.policy === 'read' || pin.policy === 'write') ? pin.policy : null;
}

const toDef = (server, tool, name, policy) => {
  let params = tool.inputSchema && tool.inputSchema.type === 'object' ? tool.inputSchema : { type: 'object', properties: {} };
  if (JSON.stringify(params).length > MAX_SCHEMA) return null;
  params = { ...params, properties: params.properties || {} };
  return {
    name, mcp: true, server: server.name, tool: tool.name, mutating: policy !== 'read', parameters: params,
    description: `[MCP server "${server.name}"] ${String(tool.description || tool.title || tool.name).slice(0, 1000)}`,
  };
};

// Lists one server's tools (raw, as the server describes them). Used by the agent's toolset and by the administrator's approval screen.
export async function discoverTools(row, deps = {}) {
  const c = clientFor(row, deps);
  try {
    await c.connect({ signal: AbortSignal.timeout(DISCOVER_MS) });
    return { ok: true, tools: (await c.listTools({ signal: AbortSignal.timeout(DISCOVER_MS) })).filter((t) => t && typeof t.name === 'string').slice(0, MAX_TOOLS_PER_SERVER) };
  } catch (e) {
    return { ok: false, error: e instanceof McpError ? e.message : 'Could not connect' };
  } finally { await c.close(); }
}

// Connects to every MCP server the user has active and exposes their tools to one agent turn. Failures are reported, never fatal.
// Returns { defs: Map, call(name,args,signal), close(), problems: [{server,error}] }.
export async function openToolset(userId, { deps = {}, servers } = {}) {
  servers ??= await activeServers(userId);
  const defs = new Map(), clients = new Map(), problems = [];
  await Promise.all(servers.map(async (row) => {
    const c = clientFor(row, deps);
    try {
      await c.connect({ signal: AbortSignal.timeout(DISCOVER_MS) });
      const tools = (await c.listTools({ signal: AbortSignal.timeout(DISCOVER_MS) })).filter((t) => t && typeof t.name === 'string').slice(0, MAX_TOOLS_PER_SERVER);
      clients.set(row.id, c);
      row.__tools = tools;
    } catch (e) { problems.push({ server: row.name, error: e instanceof McpError ? e.message : 'Could not connect' }); await c.close(); }
  }));
  for (const row of servers) {
    let unapproved = 0;
    for (const t of row.__tools || []) {
      const policy = policyFor(row, t);
      if (!policy) { unapproved += 1; continue; }
      if (defs.size >= MAX_TOOLS) break;
      let name = `${MCP_PREFIX}${slug(row.name)}__${slug(t.name)}`.slice(0, 64), n = 2;
      while (defs.has(name)) name = `${name.slice(0, 60)}_${n++}`;
      const d = toDef(row, t, name, policy);
      if (d) { d.serverId = row.id; defs.set(name, d); }
    }
    if (unapproved) problems.push({ server: row.name, error: `${unapproved} tool${unapproved === 1 ? '' : 's'} not offered: an administrator has not approved ${unapproved === 1 ? 'its' : 'their'} current definition` });
    delete row.__tools;
  }
  return {
    defs, problems,
    async call(name, args, signal) {
      const d = defs.get(name), c = d && clients.get(d.serverId);
      if (!c) return 'Error: that MCP tool is not available.';
      try {
        const r = parseResult(await c.callTool(d.tool, args && typeof args === 'object' ? args : {}, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]) : AbortSignal.timeout(CALL_MS) }));
        // A result with images or audio comes back as an object; the caller decides whether it can keep them.
        return r.media.length ? r : r.text;
      }
      catch (e) { return `Error: ${e instanceof McpError ? e.message : 'the MCP call failed'}`; }
    },
    async close() { await Promise.all([...clients.values()].map((c) => c.close())); },
  };
}
