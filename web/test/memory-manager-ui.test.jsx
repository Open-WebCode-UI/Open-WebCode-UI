import { describe, it, expect, afterEach } from 'vitest';
import { screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import MemoryManager from '../src/components/MemoryManager.jsx';
import { renderApp, userWith, ALL } from './helpers.jsx';

afterEach(cleanup);
const last = (f, method, url) => f.calls.filter((c) => c.method === method && String(c.url).startsWith(url)).at(-1);

describe('memory: suggestions from the agent', () => {
  it('a suggested note waits for the user; Keep confirms it, and a note that failed its check can only be deleted', async () => {
    const memory = {
      allowed: true, maxText: 500,
      user: { enabled: true, entries: [
        { id: 3, text: 'Prefers tea over coffee', source: 'agent', status: 'pending', pending: true, tampered: false, expiresAt: null },
        { id: 4, text: 'Edited outside the app', source: 'user', status: 'confirmed', pending: false, tampered: true, expiresAt: null },
      ] },
    };
    const { fetch } = renderApp(<MemoryManager />, { route: '/profile', user: userWith(ALL, { source: 'local' }), routes: { '/api/memory': memory, 'POST /api/memory/entries/3/confirm': { ok: true } } });
    expect(await screen.findByText('Waiting for you')).toBeInTheDocument();
    expect(screen.getByText('Failed check: not used')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Edited outside the app' })).toBeNull(); // a failed entry cannot be edited into trust
    await userEvent.click(screen.getByRole('button', { name: 'Confirm Prefers tea over coffee' }));
    await waitFor(() => expect(last(fetch, 'POST', '/api/memory/entries/3/confirm')).toBeTruthy());
  });
});
