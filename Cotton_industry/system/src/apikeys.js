import crypto from 'node:crypto';
import { audit, transaction } from './db.js';
import { HttpError, idParam } from './http.js';
import { Check } from './validate.js';

const KEY_PREFIX = 'cmk_';
// "cmk_" + 43 base64url characters (256 bits of randomness)
const KEY_FORMAT = /^cmk_[A-Za-z0-9_-]{43}$/;
const MAX_SCOPE_ITEMS = 500;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function setScope(db, keyId, itemIds) {
  db.prepare('DELETE FROM api_key_items WHERE key_id = ?').run(keyId);
  const add = db.prepare('INSERT INTO api_key_items (key_id, item_id) VALUES (?, ?)');
  for (const itemId of itemIds) add.run(keyId, itemId);
}

/**
 * Create a key. The returned `key` is the only time the full value exists outside the client's hands.
 * `itemIds` null: the key reads every item. An array: the key reads only those items (it may be empty).
 */
export function createApiKey(db, { name, canSeeCosts = false, userId = null, itemIds = null }) {
  const key = `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const scoped = Array.isArray(itemIds);
  const id = transaction(db, () => {
    const info = db
      .prepare('INSERT INTO api_keys (name, key_prefix, key_hash, can_see_costs, item_scope, created_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, key.slice(0, 12), sha256(key), canSeeCosts ? 1 : 0, scoped ? 1 : 0, userId);
    const keyId = Number(info.lastInsertRowid);
    if (scoped) setScope(db, keyId, itemIds);
    return keyId;
  });
  return { id, key };
}

/**
 * Check a presented key. Returns { id, name, canSeeCosts, scoped } or null.
 * Keys are 256-bit random values, so a plain hash lookup is appropriate (no slow hash needed).
 * The item list of a scoped key is read at query time, so changes take effect on the next call.
 */
export function verifyApiKey(db, token) {
  if (typeof token !== 'string' || !KEY_FORMAT.test(token)) return null;
  const row = db
    .prepare('SELECT id, name, can_see_costs, item_scope FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL')
    .get(sha256(token));
  if (!row) return null;
  // Record use, at most once a minute, so reads do not turn into a write every time.
  db.prepare(
    `UPDATE api_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
      WHERE id = ? AND (last_used_at IS NULL OR last_used_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-60 seconds'))`,
  ).run(row.id);
  return { id: row.id, name: row.name, canSeeCosts: row.can_see_costs === 1, scoped: row.item_scope === 1 };
}

/** MCP access for a verified key. A scoped key also loses private certificates (see mcp.js). */
export function accessForKey(key, extra = {}) {
  return { level: 'private', canSeeCosts: key.canSeeCosts, keyName: key.name, keyId: key.id, scoped: key.scoped, ...extra };
}

/**
 * "YRN-C30, RAW-MED-27" (commas, spaces or new lines) -> item ids of active items.
 * Every code must match an active item, so a typo is reported instead of silently narrowing the key.
 */
function scopeItems(db, check, raw) {
  if (typeof raw !== 'string') {
    check.fail('skus', 'Item codes must be text.');
    return [];
  }
  const codes = [...new Map(raw.split(/[\s,]+/).filter(Boolean).map((c) => [c.toLowerCase(), c])).values()];
  if (!codes.length) {
    check.fail('skus', 'List at least one item code, or choose all items.');
    return [];
  }
  if (codes.length > MAX_SCOPE_ITEMS) {
    check.fail('skus', `List ${MAX_SCOPE_ITEMS} item codes or fewer.`);
    return [];
  }
  const find = db.prepare('SELECT id FROM items WHERE sku = ? AND archived = 0');
  const ids = [];
  const unknown = [];
  for (const code of codes) {
    const row = find.get(code);
    if (row) ids.push(row.id);
    else unknown.push(code);
  }
  if (unknown.length) {
    const shown = unknown.slice(0, 5).join(', ') + (unknown.length > 5 ? ` and ${unknown.length - 5} more` : '');
    check.fail('skus', `No active item with code ${shown}.`);
  }
  return ids;
}

const LIST_SQL = `
  SELECT k.*, u.display_name AS created_by_name,
         (SELECT group_concat(i.sku, char(10)) FROM api_key_items s JOIN items i ON i.id = s.item_id WHERE s.key_id = k.id) AS scope_skus
    FROM api_keys k LEFT JOIN users u ON u.id = k.created_by`;

const listRow = (r) => ({
  id: r.id,
  name: r.name,
  key_prefix: r.key_prefix,
  can_see_costs: r.can_see_costs === 1,
  item_scope: r.item_scope === 1 ? 'selected' : 'all',
  item_skus: r.item_scope === 1 ? (r.scope_skus ? r.scope_skus.split('\n').sort() : []) : null,
  created_at: r.created_at,
  created_by: r.created_by_name ?? null,
  last_used_at: r.last_used_at,
  revoked_at: r.revoked_at,
});

export function registerApiKeyRoutes(router, { db }) {
  router.add('GET', '/api/keys', { min: 'admin' }, (ctx) => {
    ctx.json({ keys: db.prepare(`${LIST_SQL} ORDER BY k.id DESC`).all().map(listRow) });
  });

  router.add('POST', '/api/keys', { min: 'admin' }, (ctx) => {
    const check = new Check(ctx.body)
      .text('name', 'Name', { required: true, max: 60 })
      .bool('can_see_costs', 'Cost access')
      .oneOf('item_scope', 'Items', ['all', 'selected'], { fallback: 'all' });
    const itemIds = check.out.item_scope === 'selected' ? scopeItems(db, check, ctx.body?.skus ?? '') : null;
    const v = check.done();
    const { id, key } = createApiKey(db, { name: v.name, canSeeCosts: v.can_see_costs, userId: ctx.user.id, itemIds });
    const scope = itemIds ? ` (${itemIds.length} selected items)` : ' (all items)';
    audit(db, ctx.user, 'apikey.create', `#${id} ${v.name}${scope}${v.can_see_costs ? ' (can see costs)' : ''}`);
    ctx.json({ key: listRow(db.prepare(`${LIST_SQL} WHERE k.id = ?`).get(id)), secret: key }, 201);
  });

  // Change which items a scoped key can read. It applies from the key's next request.
  router.add('PUT', '/api/keys/:id/items', { min: 'admin' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const row = db.prepare('SELECT id, name, item_scope, revoked_at FROM api_keys WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Key not found.');
    if (row.revoked_at) throw new HttpError(409, 'This key is revoked. Create a new key instead.');
    if (row.item_scope !== 1) throw new HttpError(409, 'This key reads all items. Create a key for selected items instead.');
    const check = new Check(ctx.body);
    const itemIds = scopeItems(db, check, ctx.body?.skus ?? '');
    check.done();
    transaction(db, () => setScope(db, id, itemIds));
    audit(db, ctx.user, 'apikey.scope', `#${id} ${row.name} (${itemIds.length} selected items)`);
    ctx.json({ key: listRow(db.prepare(`${LIST_SQL} WHERE k.id = ?`).get(id)) });
  });

  router.add('POST', '/api/keys/:id/revoke', { min: 'admin' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const row = db.prepare('SELECT id, name, revoked_at FROM api_keys WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Key not found.');
    if (!row.revoked_at) {
      db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(id);
      audit(db, ctx.user, 'apikey.revoke', `#${id} ${row.name}`);
    }
    ctx.json({ ok: true });
  });
}
