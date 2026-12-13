import { ITEM_CATEGORIES, audit, transaction } from './db.js';
import { HttpError, idParam, toCsv } from './http.js';
import { Check, escapeLike } from './validate.js';

const round3 = (n) => Math.round(n * 1000) / 1000;
const SKU_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const MOVEMENT_TYPES = ['receipt', 'issue', 'adjustment'];

export function stockStatus(item) {
  if (item.quantity <= 0) return 'out';
  if (item.reorder_level > 0 && item.quantity <= item.reorder_level) return 'low';
  return 'ok';
}

function present(row) {
  return {
    ...row,
    archived: row.archived === 1,
    public_listing: row.public_listing === 1,
    stock_status: stockStatus(row),
  };
}

/**
 * Apply one stock movement. Must be called inside a transaction.
 * receipt/issue use `quantity` (> 0). adjustment uses `counted` (the physical count).
 */
export function applyMovement(db, itemId, user, mv) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) throw new HttpError(404, 'Item not found.');
  if (item.archived) throw new HttpError(409, 'This item is archived. Restore it before recording stock.');

  let change;
  if (mv.type === 'receipt') change = mv.quantity;
  else if (mv.type === 'issue') change = -mv.quantity;
  else change = round3(mv.counted - item.quantity);

  if (change === 0) {
    throw new HttpError(422, 'Nothing to record.', { counted: 'The count matches the quantity already in the system.' });
  }
  const after = round3(item.quantity + change);
  if (after < 0) {
    throw new HttpError(409, `Only ${item.quantity} ${item.unit} on hand, so ${-change} cannot be issued.`, {
      quantity: `Only ${item.quantity} ${item.unit} on hand.`,
    });
  }

  db.prepare(`UPDATE items SET quantity = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(after, itemId);
  const info = db
    .prepare(
      `INSERT INTO movements (item_id, type, quantity_change, quantity_after, lot, reference, note, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(itemId, mv.type, change, after, mv.lot ?? '', mv.reference ?? '', mv.note ?? '', user?.id ?? null);
  return Number(info.lastInsertRowid);
}

export function recordMovement(db, itemId, user, mv) {
  return transaction(db, () => applyMovement(db, itemId, user, mv));
}

function itemFields(body, { partial = false } = {}) {
  const c = new Check(body)
    .text('sku', 'SKU', { required: true, max: 40 })
    .text('name', 'Name', { required: true, max: 120 })
    .oneOf('category', 'Category', ITEM_CATEGORIES)
    .text('unit', 'Unit', { required: true, max: 20 })
    .text('location', 'Location', { max: 80 })
    .number('reorder_level', 'Reorder level', { required: false })
    .number('unit_cost', 'Unit cost', { required: false, decimals: 4 })
    .text('notes', 'Notes', { max: 1000, multiline: true })
    .bool('public_listing', 'Public catalogue listing');
  if (!partial) c.number('opening_quantity', 'Opening quantity', { required: false });
  if (c.out.sku && !SKU_PATTERN.test(c.out.sku)) {
    c.fail('sku', 'SKU may contain letters, numbers, dot, dash, slash and underscore only.');
  }
  const v = c.done();
  v.reorder_level ??= 0;
  return v;
}

function listItems(db, query) {
  const where = ['archived = ?'];
  const params = [query.get('status') === 'archived' ? 1 : 0];
  const q = (query.get('q') || '').trim().slice(0, 100);
  if (q) {
    const like = `%${escapeLike(q)}%`;
    where.push(`(sku LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR location LIKE ? ESCAPE '\\')`);
    params.push(like, like, like);
  }
  const category = query.get('category');
  if (category) {
    if (!ITEM_CATEGORIES.includes(category)) throw new HttpError(400, 'Unknown category.');
    where.push('category = ?');
    params.push(category);
  }
  if (query.get('low') === '1') {
    where.push('(quantity <= 0 OR (reorder_level > 0 AND quantity <= reorder_level))');
  }
  const rows = db
    .prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY name COLLATE NOCASE LIMIT 1000`)
    .all(...params);
  return rows.map(present);
}

function movementRows(db, { itemId, type, limit, offset }) {
  const where = [];
  const params = [];
  if (itemId) {
    where.push('m.item_id = ?');
    params.push(itemId);
  }
  if (type) {
    where.push('m.type = ?');
    params.push(type);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM movements m ${clause}`).get(...params).n;
  const rows = db
    .prepare(
      `SELECT m.id, m.item_id, i.sku, i.name AS item_name, i.unit, m.type, m.quantity_change, m.quantity_after,
              m.lot, m.reference, m.note, m.created_at, u.display_name AS user_name
         FROM movements m
         JOIN items i ON i.id = m.item_id
         LEFT JOIN users u ON u.id = m.user_id
         ${clause}
         ORDER BY m.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  return { rows: rows.map((r) => ({ ...r })), total };
}

function paging(query, maxLimit = 200) {
  const limit = Math.min(Math.max(parseInt(query.get('limit') || '50', 10) || 50, 1), maxLimit);
  const offset = Math.max(parseInt(query.get('offset') || '0', 10) || 0, 0);
  return { limit, offset };
}

function requireItem(db, id) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  if (!item) throw new HttpError(404, 'Item not found.');
  return item;
}

function assertSkuFree(db, sku, exceptId = 0) {
  const clash = db.prepare('SELECT id FROM items WHERE sku = ? AND id <> ?').get(sku, exceptId);
  if (clash) throw new HttpError(409, 'That SKU is already used by another item.', { sku: 'That SKU is already in use.' });
}

export function registerInventoryRoutes(router, { db }) {
  router.add('GET', '/api/items', { min: 'viewer' }, (ctx) => ctx.json({ items: listItems(db, ctx.url.searchParams) }));

  router.add('POST', '/api/items', { min: 'staff' }, (ctx) => {
    const v = itemFields(ctx.body);
    if (v.public_listing && ctx.user.role !== 'admin') {
      throw new HttpError(403, 'Only an admin can list an item in the public catalogue.');
    }
    const id = transaction(db, () => {
      assertSkuFree(db, v.sku);
      const info = db
        .prepare(
          `INSERT INTO items (sku, name, category, unit, location, reorder_level, unit_cost, notes, public_listing)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(v.sku, v.name, v.category, v.unit, v.location, v.reorder_level, v.unit_cost, v.notes, v.public_listing ? 1 : 0);
      const newId = Number(info.lastInsertRowid);
      if (v.opening_quantity > 0) {
        applyMovement(db, newId, ctx.user, { type: 'receipt', quantity: v.opening_quantity, note: 'Opening balance' });
      }
      return newId;
    });
    audit(db, ctx.user, 'item.create', `${v.sku} ${v.name}${v.public_listing ? ' (listed publicly)' : ''}`);
    ctx.json({ item: present(requireItem(db, id)) }, 201);
  });

  router.add('GET', '/api/items/:id', { min: 'viewer' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const item = present(requireItem(db, id));
    const { rows } = movementRows(db, { itemId: id, limit: 25, offset: 0 });
    ctx.json({ item, movements: rows });
  });

  router.add('PUT', '/api/items/:id', { min: 'staff' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const v = itemFields(ctx.body, { partial: true });
    let listingChanged = false;
    transaction(db, () => {
      const existing = requireItem(db, id);
      listingChanged = (existing.public_listing === 1) !== v.public_listing;
      if (listingChanged && ctx.user.role !== 'admin') {
        throw new HttpError(403, 'Only an admin can add or remove an item in the public catalogue.');
      }
      assertSkuFree(db, v.sku, id);
      db.prepare(
        `UPDATE items SET sku = ?, name = ?, category = ?, unit = ?, location = ?, reorder_level = ?,
                unit_cost = ?, notes = ?, public_listing = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
          WHERE id = ?`,
      ).run(v.sku, v.name, v.category, v.unit, v.location, v.reorder_level, v.unit_cost, v.notes, v.public_listing ? 1 : 0, id);
    });
    if (listingChanged) audit(db, ctx.user, v.public_listing ? 'item.list' : 'item.unlist', `${v.sku} ${v.name}`);
    audit(db, ctx.user, 'item.update', `${v.sku} ${v.name}`);
    ctx.json({ item: present(requireItem(db, id)) });
  });

  router.add('POST', '/api/items/:id/archive', { min: 'staff' }, (ctx) => {
    const id = idParam(ctx.params.id);
    if (typeof ctx.body?.archived !== 'boolean') throw new HttpError(422, 'Say whether to archive or restore.');
    const item = requireItem(db, id);
    db.prepare(`UPDATE items SET archived = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(
      ctx.body.archived ? 1 : 0,
      id,
    );
    audit(db, ctx.user, ctx.body.archived ? 'item.archive' : 'item.restore', item.sku);
    ctx.json({ item: present(requireItem(db, id)) });
  });

  router.add('POST', '/api/items/:id/movements', { min: 'staff' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const type = ctx.body?.type;
    const c = new Check(ctx.body)
      .oneOf('type', 'Type', MOVEMENT_TYPES)
      .text('lot', 'Lot', { max: 60 })
      .text('reference', 'Reference', { max: 80 })
      .text('note', 'Note', { max: 300, required: type === 'adjustment' });
    if (type === 'adjustment') c.number('counted', 'Counted quantity', { min: 0 });
    else c.number('quantity', 'Quantity', { greaterThanZero: true });
    const v = c.done();
    const movementId = recordMovement(db, id, ctx.user, v);
    ctx.json({ item: present(requireItem(db, id)), movement_id: movementId }, 201);
  });

  router.add('GET', '/api/movements', { min: 'viewer' }, (ctx) => {
    const q = ctx.url.searchParams;
    const type = q.get('type') || '';
    if (type && !MOVEMENT_TYPES.includes(type)) throw new HttpError(400, 'Unknown movement type.');
    const itemId = q.get('item_id') ? idParam(q.get('item_id')) : 0;
    ctx.json(movementRows(db, { itemId, type, ...paging(q) }));
  });

  router.add('GET', '/api/dashboard', { min: 'viewer' }, (ctx) => {
    const totals = db
      .prepare(
        `SELECT COUNT(*) AS items,
                COALESCE(SUM(CASE WHEN quantity <= 0 THEN 1 ELSE 0 END), 0) AS out_of_stock,
                COALESCE(SUM(CASE WHEN quantity > 0 AND reorder_level > 0 AND quantity <= reorder_level THEN 1 ELSE 0 END), 0) AS low_stock,
                COALESCE(SUM(quantity * COALESCE(unit_cost, 0)), 0) AS stock_value
           FROM items WHERE archived = 0`,
      )
      .get();
    const byCategory = db
      .prepare(
        `SELECT category, COUNT(*) AS items, COALESCE(SUM(quantity * COALESCE(unit_cost, 0)), 0) AS stock_value
           FROM items WHERE archived = 0 GROUP BY category ORDER BY category`,
      )
      .all();
    const attention = db
      .prepare(
        `SELECT * FROM items
          WHERE archived = 0 AND (quantity <= 0 OR (reorder_level > 0 AND quantity <= reorder_level))
          ORDER BY quantity * 1.0 / CASE WHEN reorder_level > 0 THEN reorder_level ELSE 1 END, name COLLATE NOCASE
          LIMIT 10`,
      )
      .all();
    const cookbook = db
      .prepare(
        `SELECT COALESCE(SUM(visibility = 'public'), 0) AS public_entries,
                COALESCE(SUM(visibility = 'private'), 0) AS private_entries FROM cookbook`,
      )
      .get();
    ctx.json({
      totals: { ...totals, stock_value: Math.round(totals.stock_value * 100) / 100 },
      by_category: byCategory.map((r) => ({ ...r, stock_value: Math.round(r.stock_value * 100) / 100 })),
      attention: attention.map(present),
      recent_movements: movementRows(db, { limit: 8, offset: 0 }).rows,
      cookbook: { ...cookbook },
    });
  });

  router.add('GET', '/api/export/items.csv', { min: 'viewer' }, (ctx) => {
    const rows = db.prepare('SELECT * FROM items ORDER BY sku COLLATE NOCASE').all();
    const csv = toCsv(
      ['SKU', 'Name', 'Category', 'Unit', 'Quantity on hand', 'Reorder level', 'Unit cost', 'Stock value', 'Location', 'Status', 'Archived', 'Notes'],
      rows.map((r) => [
        r.sku,
        r.name,
        r.category,
        r.unit,
        r.quantity,
        r.reorder_level,
        r.unit_cost,
        r.unit_cost === null ? '' : Math.round(r.quantity * r.unit_cost * 100) / 100,
        r.location,
        stockStatus(r),
        r.archived ? 'yes' : 'no',
        r.notes,
      ]),
    );
    ctx.csv('inventory.csv', csv);
  });

  router.add('GET', '/api/export/movements.csv', { min: 'viewer' }, (ctx) => {
    const { rows } = movementRows(db, { limit: 50000, offset: 0 });
    const csv = toCsv(
      ['Date (UTC)', 'SKU', 'Item', 'Type', 'Change', 'Unit', 'Quantity after', 'Lot', 'Reference', 'Note', 'Recorded by'],
      rows.map((r) => [r.created_at, r.sku, r.item_name, r.type, r.quantity_change, r.unit, r.quantity_after, r.lot, r.reference, r.note, r.user_name ?? '']),
    );
    ctx.csv('stock-movements.csv', csv);
  });
}
