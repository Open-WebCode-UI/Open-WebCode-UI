import express from 'express';
import { getKnex } from '../db/index.js';
import { defineRoutes, fail, validate, z } from '../http.js';
import { audit } from '../audit.js';
import { assertSafeUrl } from '../net-guard.js';
import { dto, userMcpAllowed, createServer, updateServer, deleteServer, listForUser, setUserDisabled } from '../mcp/store.js';
import { discoverTools, toolHash, policyFor, parsePins } from '../mcp/runtime.js';

const name = z.string().min(1).max(24);
const url = z.string().min(1).max(1000);
const headers = z.record(z.string(), z.string()).optional();
const MAX_TOOLS_PER_SERVER = 50;

// Lists a server's tools for the signed-in user's test button. Never echoes credentials; messages are the client's own short, safe strings.
async function probe(row, deps) {
  const d = await discoverTools(row, deps);
  if (!d.ok) return { ok: false, error: d.error };
  return { ok: true, tools: d.tools.map((t) => { const policy = policyFor(row, t); return { name: t.name, description: String(t.description || t.title || t.name).slice(0, 200), readOnly: policy === 'read', ...(row.scope === 'tenant' ? { approved: policy !== null } : {}) }; }) };
}

export function mcpRouter({ deps = {} } = {}) {
  const r = express.Router();
  const route = defineRoutes(r, '/api');
  const row = async (id) => { const n = Number(id); return (Number.isInteger(n) && await getKnex()('mcp_servers').where({ id: n }).first()) || fail(404, 'not_found'); };
  const mine = async (req) => { const s = await row(req.params.id); if (s.scope !== 'user' || s.user_id !== req.user.id) fail(404, 'not_found'); return s; };
  const requireOwnAllowed = () => { if (!userMcpAllowed()) fail(403, 'user_mcp_disabled', { message: 'Your administrator has turned off personal MCP servers.' }); };
  const publicUrl = async (u) => { await assertSafeUrl(u, { lookup: deps.lookup }).catch((e) => fail(400, e.message === 'private_address_blocked' ? 'private_address_blocked' : e.message)); };

  // ---- the signed-in user's view: organization servers (they may switch off) and their own
  route.get('/mcp/servers', 'mcp.use', async (req, res) => res.json(await listForUser(req.user.id)));
  // Switch a server on or off for yourself. organization servers are never changed for anyone else.
  route.put('/mcp/servers/:id/enabled', 'mcp.use', async (req, res) => {
    const { enabled } = validate(z.object({ enabled: z.boolean() }), req.body), s = await row(req.params.id);
    if (s.scope === 'tenant') { if (!s.enabled) fail(404, 'not_found'); await setUserDisabled(req.user.id, s.id, !enabled); }
    else if (s.user_id === req.user.id) await getKnex()('mcp_servers').where({ id: s.id }).update({ enabled: +enabled });
    else fail(404, 'not_found');
    await audit(req.user.id, 'mcp.toggle', s.name, { enabled, scope: s.scope });
    res.json({ ok: true });
  });

  // ---- a user's own servers (public https hosts only)
  route.post('/mcp/my-servers', 'profile.mcp.edit', async (req, res) => {
    requireOwnAllowed();
    const b = validate(z.object({ name, url, headers, enabled: z.boolean().default(true) }), req.body);
    await publicUrl(b.url);
    const s = await createServer({ scope: 'user', userId: req.user.id, ...b });
    await audit(req.user.id, 'mcp.user.create', s.name, { host: new URL(s.url).host });
    res.status(201).json(await dto(s));
  });
  route.put('/mcp/my-servers/:id', 'profile.mcp.edit', async (req, res) => {
    requireOwnAllowed();
    const s = await mine(req), b = validate(z.object({ name: name.optional(), url: url.optional(), headers, enabled: z.boolean().optional() }), req.body);
    if (b.url) await publicUrl(b.url);
    const out = await updateServer(s, b);
    await audit(req.user.id, 'mcp.user.update', out.row.name, { fields: Object.keys(b).filter((k) => k !== 'headers'), headersChanged: b.headers !== undefined });
    res.json({ ...dto(out.row), headersCleared: out.headersCleared });
  });
  route.delete('/mcp/my-servers/:id', 'profile.mcp.edit', async (req, res) => {
    const s = await mine(req); await deleteServer(s.id); await audit(req.user.id, 'mcp.user.delete', s.name); res.json({ ok: true });
  });
  route.post('/mcp/my-servers/:id/test', 'profile.mcp.edit', async (req, res) => { requireOwnAllowed(); const s = await mine(req); await publicUrl(s.url); res.json(await probe(s, deps)); });

  // ---- organization servers (administrators)
  route.get('/admin/mcp-servers', 'mcp.read', async (_req, res) => res.json((await getKnex()('mcp_servers').where({ scope: 'tenant' }).orderBy('name')).map((s) => dto(s))));
  const tenantBody = z.object({ name, url, headers, enabled: z.boolean().default(true), allowPrivate: z.boolean().default(false) });
  const checkTenantUrl = async (u, allowPrivate) => { await assertSafeUrl(u, { allowPrivate, lookup: deps.lookup }).catch((e) => fail(400, e.message)); };
  route.post('/admin/mcp-servers', { perm: 'mcp.write', stepup: true }, async (req, res) => {
    const b = validate(tenantBody, req.body);
    await checkTenantUrl(b.url, b.allowPrivate);
    const s = await createServer({ scope: 'tenant', ...b });
    await audit(req.user.id, 'mcp.tenant.create', s.name, { host: new URL(s.url).host, allowPrivate: b.allowPrivate });
    res.status(201).json(await dto(s));
  });
  route.put('/admin/mcp-servers/:id', { perm: 'mcp.write', stepup: true }, async (req, res) => {
    const s = await row(req.params.id); if (s.scope !== 'tenant') fail(404, 'not_found');
    const b = validate(tenantBody.partial(), req.body);
    await checkTenantUrl(b.url ?? s.url, b.allowPrivate ?? !!s.allow_private);
    const out = await updateServer(s, b);
    // A different address is a different server: the tools approved for the old one do not carry over.
    if (b.url && b.url !== s.url) await getKnex()('mcp_servers').where({ id: s.id }).update({ tool_pins: null });
    await audit(req.user.id, 'mcp.tenant.update', out.row.name, { fields: Object.keys(b).filter((k) => k !== 'headers'), headersChanged: b.headers !== undefined });
    res.json({ ...dto(out.row), headersCleared: out.headersCleared });
  });
  route.delete('/admin/mcp-servers/:id', { perm: 'mcp.write', stepup: true }, async (req, res) => {
    const s = await row(req.params.id); if (s.scope !== 'tenant') fail(404, 'not_found');
    await deleteServer(s.id); await audit(req.user.id, 'mcp.tenant.delete', s.name); res.json({ ok: true });
  });
  route.post('/admin/mcp-servers/:id/test', 'mcp.write', async (req, res) => {
    const s = await row(req.params.id); if (s.scope !== 'tenant') fail(404, 'not_found');
    await checkTenantUrl(s.url, !!s.allow_private);
    res.json(await probe(s, deps));
  });

  // Tool approval for an organization server. Lists the tools as the server describes them now, with the status of each against what
  // an administrator approved: "new" (never approved), "approved", or "changed" (its definition differs from the approved one, so it is not offered).
  route.get('/admin/mcp-servers/:id/tools', 'mcp.read', async (req, res) => {
    const s = await row(req.params.id); if (s.scope !== 'tenant') fail(404, 'not_found');
    await checkTenantUrl(s.url, !!s.allow_private);
    const d = await discoverTools(s, deps);
    if (!d.ok) return res.json({ ok: false, error: d.error });
    const pins = parsePins(s), present = new Set(d.tools.map((t) => t.name));
    res.json({
      ok: true,
      tools: d.tools.map((t) => {
        const pin = pins[t.name], hash = toolHash(t);
        return { name: t.name, description: String(t.description || t.title || '').slice(0, 300), hash, status: !pin ? 'new' : pin.hash === hash ? 'approved' : 'changed', policy: pin?.policy ?? null, claimsReadOnly: t.annotations?.readOnlyHint === true };
      }),
      gone: Object.keys(pins).filter((n) => !present.has(n)),
    });
  });
  // Saves the approval. Each tool comes with the hash the administrator reviewed; if the live definition differs, nothing is saved.
  route.put('/admin/mcp-servers/:id/tools', { perm: 'mcp.write', stepup: true }, async (req, res) => {
    const s = await row(req.params.id); if (s.scope !== 'tenant') fail(404, 'not_found');
    await checkTenantUrl(s.url, !!s.allow_private);
    const b = validate(z.object({ tools: z.array(z.object({ name: z.string().min(1).max(200), hash: z.string().regex(/^[0-9a-f]{64}$/), policy: z.enum(['read', 'write']) })).max(MAX_TOOLS_PER_SERVER) }), req.body);
    const d = await discoverTools(s, deps);
    if (!d.ok) fail(502, 'discovery_failed', { message: d.error });
    const live = new Map(d.tools.map((t) => [t.name, t]));
    const pins = {};
    for (const t of b.tools) {
      const cur = live.get(t.name);
      if (!cur || toolHash(cur) !== t.hash) fail(409, 'tools_changed', { message: `"${t.name}" changed or disappeared since you reviewed it. Reload the list and review it again.` });
      pins[t.name] = { hash: t.hash, policy: t.policy };
    }
    await getKnex()('mcp_servers').where({ id: s.id }).update({ tool_pins: Object.keys(pins).length ? JSON.stringify(pins) : null });
    const read = b.tools.filter((t) => t.policy === 'read').length;
    await audit(req.user.id, 'mcp.tenant.tools', s.name, { approved: b.tools.length, read, write: b.tools.length - read });
    res.json({ ok: true, approved: b.tools.length });
  });
  return r;
}
