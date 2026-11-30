import { describe, it, expect, afterEach } from 'vitest';
import { screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import McpServers from '../src/pages/admin/McpServers.jsx';
import { renderApp, userWith, ALL } from './helpers.jsx';

afterEach(cleanup);
const last = (f, method, url) => f.calls.filter((c) => c.method === method && String(c.url).startsWith(url)).at(-1);

describe('admin: approving an organization MCP server\'s tools', () => {
  it('shows each tool as new, does not trust the server\'s read-only claim, and saves the policy the administrator chose', async () => {
    const server = { id: 1, scope: 'tenant', name: 'docs', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: [], allowPrivate: false };
    const { fetch } = renderApp(<McpServers />, {
      route: '/admin/mcp-servers',
      user: userWith([...ALL, 'mcp.read', 'mcp.write', 'settings.write'], { source: 'local' }),
      routes: {
        '/api/admin/mcp-servers': [server],
        '/api/admin/general': { userMcpAllowed: true },
        '/api/admin/mcp-servers/1/tools': { ok: true, tools: [{ name: 'lookup', description: 'Look up a term', hash: 'a'.repeat(64), status: 'new', policy: null, claimsReadOnly: true }], gone: [] },
        'PUT /api/admin/mcp-servers/1/tools': { ok: true, approved: 1 },
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Tools' }));
    const dlg = await screen.findByRole('dialog', { name: 'Tools of docs' });
    expect(within(dlg).getByText('lookup')).toBeInTheDocument();
    expect(within(dlg).getByText(/That claim is not trusted/)).toBeInTheDocument();
    await userEvent.click(within(dlg).getByRole('combobox', { name: 'Policy for lookup' }));
    await userEvent.click(await screen.findByRole('option', { name: /Read \(no approval per call\)/ }));
    await userEvent.click(within(dlg).getByRole('button', { name: 'Save approvals' }));
    await waitFor(() => expect(last(fetch, 'PUT', '/api/admin/mcp-servers/1/tools')).toBeTruthy());
    expect(last(fetch, 'PUT', '/api/admin/mcp-servers/1/tools').body).toEqual({ tools: [{ name: 'lookup', hash: 'a'.repeat(64), policy: 'read' }] });
  });
});
