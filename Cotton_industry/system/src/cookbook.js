import { COOKBOOK_CATEGORIES, audit } from './db.js';
import { HttpError, idParam } from './http.js';
import { Check, escapeLike, normaliseTags } from './validate.js';

const tagList = (s) => (s ? s.split(',') : []);

/**
 * What the PUBLIC website may see. This is an explicit allowlist: new columns added to the
 * table are NOT exposed publicly unless they are added here on purpose.
 */
export function toPublic(row, { withBody = false } = {}) {
  const out = {
    id: row.id,
    title: row.title,
    category: row.category,
    summary: row.summary,
    tags: tagList(row.tags),
    updated_at: row.updated_at,
  };
  if (withBody) out.body = row.body;
  return out;
}

/** What signed-in staff see. */
function toInternal(row, { withBody = false } = {}) {
  const out = {
    id: row.id,
    title: row.title,
    category: row.category,
    summary: row.summary,
    tags: tagList(row.tags),
    visibility: row.visibility,
    created_at: row.created_at,
    updated_at: row.updated_at,
    updated_by: row.updated_by_name ?? null,
  };
  if (withBody) {
    out.body = row.body;
    out.internal_notes = row.internal_notes;
  }
  return out;
}

function fields(body) {
  const c = new Check(body)
    .text('title', 'Title', { required: true, max: 120 })
    .oneOf('category', 'Category', COOKBOOK_CATEGORIES)
    .text('summary', 'Summary', { max: 300 })
    .text('body', 'Body', { max: 20000, multiline: true })
    .text('internal_notes', 'Internal notes', { max: 5000, multiline: true })
    .oneOf('visibility', 'Visibility', ['public', 'private'], { fallback: 'private' });
  const tags = normaliseTags(body?.tags ?? '');
  if (tags.error) c.fail('tags', tags.error);
  c.out.tags = tags.value;
  const v = c.done();
  if (v.visibility === 'public' && !v.summary) {
    throw new HttpError(422, 'Some fields need attention.', { summary: 'Add a short summary before publishing.' });
  }
  return v;
}

const SELECT_WITH_USER = `SELECT c.*, u.display_name AS updated_by_name
                            FROM cookbook c LEFT JOIN users u ON u.id = c.updated_by`;

function requireEntry(db, id) {
  const row = db.prepare(`${SELECT_WITH_USER} WHERE c.id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Entry not found.');
  return row;
}

export function registerCookbookRoutes(router, { db }) {
  // ---------- Public (no sign-in) ----------
  router.add('GET', '/api/public/cookbook', { public: true }, (ctx) => {
    const rows = db
      .prepare(
        `SELECT id, title, category, summary, tags, updated_at
           FROM cookbook WHERE visibility = 'public' ORDER BY title COLLATE NOCASE`,
      )
      .all();
    ctx.res.setHeader('Cache-Control', 'no-cache');
    ctx.json({ entries: rows.map((r) => toPublic(r)) });
  });

  router.add('GET', '/api/public/cookbook/:id', { public: true }, (ctx) => {
    const id = idParam(ctx.params.id);
    const row = db.prepare(`SELECT * FROM cookbook WHERE id = ? AND visibility = 'public'`).get(id);
    // Private entries answer exactly like missing ones.
    if (!row) throw new HttpError(404, 'Entry not found.');
    ctx.res.setHeader('Cache-Control', 'no-cache');
    ctx.json({ entry: toPublic(row, { withBody: true }) });
  });

  // ---------- Internal (signed in) ----------
  router.add('GET', '/api/cookbook', { min: 'viewer' }, (ctx) => {
    const q = ctx.url.searchParams;
    const where = [];
    const params = [];
    const text = (q.get('q') || '').trim().slice(0, 100);
    if (text) {
      const like = `%${escapeLike(text)}%`;
      where.push(`(c.title LIKE ? ESCAPE '\\' OR c.summary LIKE ? ESCAPE '\\' OR c.body LIKE ? ESCAPE '\\' OR c.tags LIKE ? ESCAPE '\\')`);
      params.push(like, like, like, like);
    }
    const category = q.get('category');
    if (category) {
      if (!COOKBOOK_CATEGORIES.includes(category)) throw new HttpError(400, 'Unknown category.');
      where.push('c.category = ?');
      params.push(category);
    }
    const visibility = q.get('visibility');
    if (visibility) {
      if (!['public', 'private'].includes(visibility)) throw new HttpError(400, 'Unknown visibility.');
      where.push('c.visibility = ?');
      params.push(visibility);
    }
    const rows = db
      .prepare(`${SELECT_WITH_USER} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY c.title COLLATE NOCASE LIMIT 500`)
      .all(...params);
    ctx.json({ entries: rows.map((r) => toInternal(r)) });
  });

  router.add('GET', '/api/cookbook/:id', { min: 'viewer' }, (ctx) => {
    ctx.json({ entry: toInternal(requireEntry(db, idParam(ctx.params.id)), { withBody: true }) });
  });

  router.add('POST', '/api/cookbook', { min: 'staff' }, (ctx) => {
    const v = fields(ctx.body);
    if (v.visibility === 'public' && ctx.user.role !== 'admin') {
      throw new HttpError(403, 'Only an admin can publish an entry to the public website.');
    }
    const info = db
      .prepare(
        `INSERT INTO cookbook (title, category, summary, body, tags, internal_notes, visibility, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(v.title, v.category, v.summary, v.body, v.tags, v.internal_notes, v.visibility, ctx.user.id, ctx.user.id);
    const id = Number(info.lastInsertRowid);
    audit(db, ctx.user, v.visibility === 'public' ? 'cookbook.create.public' : 'cookbook.create', `#${id} ${v.title}`);
    ctx.json({ entry: toInternal(requireEntry(db, id), { withBody: true }) }, 201);
  });

  router.add('PUT', '/api/cookbook/:id', { min: 'staff' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const existing = requireEntry(db, id);
    const v = fields(ctx.body);
    const touchesPublic = existing.visibility === 'public' || v.visibility === 'public';
    if (touchesPublic && ctx.user.role !== 'admin') {
      throw new HttpError(403, 'Only an admin can edit or publish entries that are visible on the public website.');
    }
    db.prepare(
      `UPDATE cookbook SET title = ?, category = ?, summary = ?, body = ?, tags = ?, internal_notes = ?,
              visibility = ?, updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
        WHERE id = ?`,
    ).run(v.title, v.category, v.summary, v.body, v.tags, v.internal_notes, v.visibility, ctx.user.id, id);
    if (existing.visibility !== v.visibility) {
      audit(db, ctx.user, v.visibility === 'public' ? 'cookbook.publish' : 'cookbook.unpublish', `#${id} ${v.title}`);
    } else {
      audit(db, ctx.user, 'cookbook.update', `#${id} ${v.title}`);
    }
    ctx.json({ entry: toInternal(requireEntry(db, id), { withBody: true }) });
  });

  router.add('DELETE', '/api/cookbook/:id', { min: 'admin' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const existing = requireEntry(db, id);
    db.prepare('DELETE FROM cookbook WHERE id = ?').run(id);
    audit(db, ctx.user, 'cookbook.delete', `#${id} ${existing.title} (${existing.visibility})`);
    ctx.json({ ok: true });
  });
}
