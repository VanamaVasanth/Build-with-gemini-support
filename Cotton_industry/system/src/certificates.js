import crypto from 'node:crypto';
import { audit } from './db.js';
import { HttpError, idParam } from './http.js';
import { Check } from './validate.js';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Base64 is 4 characters per 3 bytes. The request body also carries a little JSON around the file.
const MAX_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4;
const MAX_BODY_BYTES = MAX_BASE64_CHARS + 16 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Only these document types are accepted. The type is decided by the file's own bytes, never by its name or the browser's claim. */
const FILE_TYPES = [
  { mime: 'application/pdf', ext: 'pdf', matches: (b) => b.length > 5 && b.subarray(0, 5).toString('latin1') === '%PDF-' },
  { mime: 'image/png', ext: 'png', matches: (b) => b.length > 8 && b.subarray(0, 8).equals(PNG_SIGNATURE) },
  { mime: 'image/jpeg', ext: 'jpg', matches: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];

export const detectFileType = (buffer) => FILE_TYPES.find((t) => t.matches(buffer)) ?? null;
const extensionFor = (mime) => FILE_TYPES.find((t) => t.mime === mime)?.ext ?? 'bin';

const today = () => new Date().toISOString().slice(0, 10);
/** A certificate is expired once its valid-until date has passed. No date entered means it is never marked expired. */
export const isExpired = (validUntil, now = today()) => Boolean(validUntil) && validUntil < now;

/** A safe download name made from the title only: letters, numbers and dashes. */
function downloadName(title, mime) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'certificate';
  return `${slug}.${extensionFor(mime)}`;
}

export const certificateUri = (id) => `cotton://certificates/${id}`;

// Columns that are safe to list. `data` (the document itself) is never part of a listing.
const META_COLUMNS = 'c.id, c.title, c.issuer, c.certificate_number, c.valid_until, c.visibility, c.mime_type, c.size_bytes, c.sha256, c.updated_at';

/** Certificates an application may be told about. Public callers: public and not expired. Key holders: everything. */
export function listCertificates(db, { publicOnly }) {
  const sql = publicOnly
    ? `SELECT ${META_COLUMNS} FROM certificates c
        WHERE c.visibility = 'public' AND (c.valid_until IS NULL OR c.valid_until >= ?)
        ORDER BY c.title COLLATE NOCASE`
    : `SELECT ${META_COLUMNS} FROM certificates c ORDER BY c.title COLLATE NOCASE`;
  return publicOnly ? db.prepare(sql).all(today()) : db.prepare(sql).all();
}

/** One certificate including its document, or null. Not found and not allowed look the same. */
export function loadCertificate(db, id, { publicOnly }) {
  const row = db.prepare(`SELECT ${META_COLUMNS}, c.data FROM certificates c WHERE c.id = ?`).get(id);
  if (!row) return null;
  if (publicOnly && (row.visibility !== 'public' || isExpired(row.valid_until))) return null;
  return row;
}

// ---------- Staff API ----------

const staffMeta = (r) => ({
  id: r.id,
  title: r.title,
  issuer: r.issuer,
  certificate_number: r.certificate_number,
  valid_until: r.valid_until,
  expired: isExpired(r.valid_until),
  visibility: r.visibility,
  file_type: r.mime_type,
  size_bytes: r.size_bytes,
  sha256: r.sha256,
  updated_at: r.updated_at,
  updated_by: r.updated_by_name ?? null,
});

function isRealDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function metadata(body) {
  const c = new Check(body)
    .text('title', 'Title', { required: true, max: 120 })
    .text('issuer', 'Issuing body', { required: true, max: 120 })
    .text('certificate_number', 'Certificate number', { max: 80 })
    .oneOf('visibility', 'Visibility', ['public', 'private'], { fallback: 'private' });
  const raw = body?.valid_until;
  if (raw === undefined || raw === null || raw === '') c.out.valid_until = null;
  else if (typeof raw !== 'string' || !isRealDate(raw)) c.fail('valid_until', 'Enter a real date, for example 2027-03-31.');
  else c.out.valid_until = raw;
  return c.done();
}

function decodeFile(body) {
  const encoded = body?.file_base64;
  const bad = (message) => new HttpError(422, 'Some fields need attention.', { file_base64: message });
  if (typeof encoded !== 'string' || !encoded) throw bad('Choose a PDF, PNG or JPEG file.');
  if (encoded.length > MAX_BASE64_CHARS) throw bad(`The file is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MB.`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw bad('The file could not be read.');
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_FILE_BYTES) throw bad(`The file must be between 1 byte and ${MAX_FILE_BYTES / (1024 * 1024)} MB.`);
  const type = detectFileType(buffer);
  if (!type) throw bad('Only PDF, PNG and JPEG files are accepted.');
  return { buffer, mime: type.mime };
}

const SELECT_WITH_USER = `SELECT ${META_COLUMNS}, u.display_name AS updated_by_name
                            FROM certificates c LEFT JOIN users u ON u.id = c.updated_by`;

function requireCertificate(db, id) {
  const row = db.prepare(`${SELECT_WITH_USER} WHERE c.id = ?`).get(id);
  if (!row) throw new HttpError(404, 'Certificate not found.');
  return row;
}

const PUBLISH_MESSAGE = 'Only an admin can publish a certificate, or change one that is already public.';

export function registerCertificateRoutes(router, { db }) {
  router.add('GET', '/api/certificates', { min: 'viewer' }, (ctx) => {
    const rows = db.prepare(`${SELECT_WITH_USER} ORDER BY c.title COLLATE NOCASE`).all();
    ctx.json({ certificates: rows.map(staffMeta), max_file_bytes: MAX_FILE_BYTES });
  });

  router.add('POST', '/api/certificates', { min: 'staff', maxBody: MAX_BODY_BYTES }, (ctx) => {
    // Check the details and the file together, so the form can show every problem at once.
    const problems = {};
    const attempt = (fn) => {
      try {
        return fn();
      } catch (err) {
        if (!(err instanceof HttpError) || !err.fields) throw err;
        Object.assign(problems, err.fields);
        return null;
      }
    };
    const fields = attempt(() => metadata(ctx.body));
    const file = attempt(() => decodeFile(ctx.body));
    if (Object.keys(problems).length) throw new HttpError(422, 'Some fields need attention.', problems);
    if (fields.visibility === 'public' && ctx.user.role !== 'admin') throw new HttpError(403, PUBLISH_MESSAGE);

    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const info = db
      .prepare(
        `INSERT INTO certificates (title, issuer, certificate_number, valid_until, visibility, mime_type, size_bytes, sha256, data, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(fields.title, fields.issuer, fields.certificate_number, fields.valid_until, fields.visibility, file.mime, file.buffer.length, sha256, file.buffer, ctx.user.id, ctx.user.id);
    const id = Number(info.lastInsertRowid);
    audit(db, ctx.user, fields.visibility === 'public' ? 'certificate.create.public' : 'certificate.create', `#${id} ${fields.title}`);
    ctx.json({ certificate: staffMeta(requireCertificate(db, id)) }, 201);
  });

  router.add('GET', '/api/certificates/:id/file', { min: 'viewer' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const row = db.prepare('SELECT title, mime_type, data FROM certificates WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Certificate not found.');
    // Always a download, never shown inside the staff page.
    ctx.file(Buffer.from(row.data), row.mime_type, downloadName(row.title, row.mime_type));
  });

  router.add('PUT', '/api/certificates/:id', { min: 'staff' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const existing = requireCertificate(db, id);
    const v = metadata(ctx.body);
    if ((existing.visibility === 'public' || v.visibility === 'public') && ctx.user.role !== 'admin') {
      throw new HttpError(403, PUBLISH_MESSAGE);
    }
    db.prepare(
      `UPDATE certificates SET title = ?, issuer = ?, certificate_number = ?, valid_until = ?, visibility = ?,
              updated_by = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
        WHERE id = ?`,
    ).run(v.title, v.issuer, v.certificate_number, v.valid_until, v.visibility, ctx.user.id, id);
    const action = existing.visibility === v.visibility ? 'certificate.update' : v.visibility === 'public' ? 'certificate.publish' : 'certificate.unpublish';
    audit(db, ctx.user, action, `#${id} ${v.title}`);
    ctx.json({ certificate: staffMeta(requireCertificate(db, id)) });
  });

  router.add('DELETE', '/api/certificates/:id', { min: 'admin' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const existing = requireCertificate(db, id);
    db.prepare('DELETE FROM certificates WHERE id = ?').run(id);
    audit(db, ctx.user, 'certificate.delete', `#${id} ${existing.title} (${existing.visibility})`);
    ctx.json({ ok: true });
  });
}
