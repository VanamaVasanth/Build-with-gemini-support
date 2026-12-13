export class HttpError extends Error {
  constructor(status, message, fields) {
    super(message);
    this.status = status;
    this.fields = fields;
  }
}

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/** Read and parse a JSON request body. Only application/json is accepted. */
export async function readJson(req, limit = 256 * 1024) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Requests must be sent as JSON.');
  const chunks = [];
  let size = 0;
  let tooBig = false;
  // An oversized body is read and thrown away rather than abandoned: closing the connection while the
  // client is still sending makes it see a network error instead of our 413 message. A hard cap still
  // protects the server from endless uploads.
  const hardCap = Math.max(limit * 4, limit + 4 * 1024 * 1024);
  for await (const chunk of req) {
    size += chunk.length;
    if (size > hardCap) {
      req.destroy();
      throw new HttpError(413, 'The request is too large.');
    }
    if (tooBig) continue;
    if (size > limit) {
      tooBig = true;
      chunks.length = 0;
    } else {
      chunks.push(chunk);
    }
  }
  if (tooBig) throw new HttpError(413, 'The request is too large.');
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is not valid JSON.');
  }
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendText(res, status, type, text, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

/** Positive integer from a URL segment, or a 404. */
export function idParam(value) {
  if (!/^\d{1,12}$/.test(value)) throw new HttpError(404, 'Not found.');
  return Number(value);
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (key && !(key in out)) out[key] = part.slice(i + 1).trim();
  }
  return out;
}

/** Tiny router: add(method, '/api/items/:id', options, handler). */
export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, options, handler) {
    const keys = [];
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const source = escaped.replace(/:([a-z_]+)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    });
    this.routes.push({ method, re: new RegExp(`^${source}/?$`), keys, options, handler });
  }

  match(method, pathname) {
    const allow = new Set();
    for (const route of this.routes) {
      const m = route.re.exec(pathname);
      if (!m) continue;
      if (route.method !== method) {
        allow.add(route.method);
        continue;
      }
      const params = {};
      route.keys.forEach((key, i) => {
        try {
          params[key] = decodeURIComponent(m[i + 1]);
        } catch {
          params[key] = '';
        }
      });
      return { route, params };
    }
    return allow.size ? { methodNotAllowed: true, allow: [...allow] } : null;
  }
}

/** CSV with protection against spreadsheet formula injection. */
export function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'number' ? String(value) : String(value);
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
