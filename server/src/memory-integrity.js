import { createHmac } from 'node:crypto';
import { config } from './config.js';

// Each memory entry carries an HMAC over the fields that decide what the agent sees: who it belongs to, where it came from, whether it is
// confirmed, when it expires, and its text. An entry whose MAC does not verify (edited directly in the database, or restored from a
// backup of another server) is never loaded into the agent's context, and the user sees it flagged in Memory.
const KEY = () => createHmac('sha256', config.encryptionKey).update('memory-entry-mac-v1').digest();

export function entryMac(r) {
  const fields = [r.user_id, r.project_id ?? '', r.source, r.status, r.created_at, r.expires_at ?? '', r.text];
  return createHmac('sha256', KEY()).update(fields.map((f) => String(f)).join('\x1f')).digest('hex');
}
export const macOk = (r) => !!r.mac && r.mac === entryMac(r);
