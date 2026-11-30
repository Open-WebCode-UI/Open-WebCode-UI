import { entryMac } from '../../memory-integrity.js';

// Memory: entries get a status (agent-written ones wait for the user's confirmation), an expiry for unconfirmed ones, and an integrity MAC.
// MCP: tenant servers get a pin per tool (approved definition hash and read/write policy), so a changed tool is not offered until re-approved.
export async function up(knex) {
  await knex.schema.alterTable('memory_entries', (t) => {
    t.string('status', 16).notNullable().defaultTo('confirmed');
    t.bigInteger('expires_at').nullable();
    t.string('mac', 64).nullable();
  });
  await knex.schema.alterTable('mcp_servers', (t) => { t.text('tool_pins', 'longtext').nullable(); });
  // Existing entries were saved before this change: they count as confirmed, and get a MAC so they keep working.
  for (const r of await knex('memory_entries').select('*')) await knex('memory_entries').where({ id: r.id }).update({ mac: entryMac(r) });
}

export async function down(knex) {
  await knex.schema.alterTable('memory_entries', (t) => { t.dropColumn('status'); t.dropColumn('expires_at'); t.dropColumn('mac'); });
  await knex.schema.alterTable('mcp_servers', (t) => { t.dropColumn('tool_pins'); });
}
