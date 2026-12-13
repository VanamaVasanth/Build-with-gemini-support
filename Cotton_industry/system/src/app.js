import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { registerAccountRoutes } from './accounts.js';
import { registerApiKeyRoutes } from './apikeys.js';
import { LoginLimiter, getSessionUser, purgeExpiredSessions, roleRank } from './auth.js';
import { registerCertificateRoutes } from './certificates.js';
import { createMcpHttpHandler } from './mcp-http.js';
import { registerCookbookRoutes } from './cookbook.js';
import { openDb } from './db.js';
import { HttpError, MIME, Router, parseCookies, readJson, sendJson, sendText } from './http.js';
import { registerInventoryRoutes } from './inventory.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SITE_FOLDERS = new Set(['css', 'js', 'images']);

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self' mailto:",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(res, config) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (config.secureCookies) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
}

function clientIp(req, config) {
  if (config.trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

/** Reject state-changing requests that did not come from this site. */
function checkSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let host = '';
    try {
      host = new URL(origin).host;
    } catch {
      /* falls through to rejection */
    }
    if (host !== req.headers.host) throw new HttpError(403, 'Cross-site requests are not allowed.');
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site requests are not allowed.');
}

/**
 * Map a URL path to a file. Only these places are ever served:
 *   /app/*                      -> system/web/
 *   /<name>.html and /          -> the public site folder (top level only)
 *   /css/*, /js/*, /images/*    -> the public site folder
 * Everything else (system/src, system/data, dotfiles, ..) is a 404.
 */
function resolveStatic(pathname, config) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.split('/').filter(Boolean);
  if (segments.some((s) => s.startsWith('.'))) return null;

  let base;
  let rel;
  if (segments[0] === 'app') {
    base = config.webDir;
    rel = segments.slice(1);
    if (rel.length === 0 || decoded.endsWith('/')) rel.push('index.html');
  } else if (segments.length === 0) {
    base = config.siteDir;
    rel = ['index.html'];
  } else if (segments.length === 1 && segments[0].endsWith('.html')) {
    base = config.siteDir;
    rel = segments;
  } else if (segments.length >= 2 && SITE_FOLDERS.has(segments[0])) {
    base = config.siteDir;
    rel = segments;
  } else {
    return null;
  }

  const full = path.join(base, ...rel);
  if (!full.startsWith(base + path.sep)) return null;
  if (!MIME[path.extname(full).toLowerCase()]) return null;
  return { full, app: segments[0] === 'app' };
}

function serveStatic(req, res, url, config) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    throw new HttpError(405, 'Method not allowed.');
  }
  if (url.pathname === '/app') {
    res.writeHead(301, { Location: '/app/' });
    res.end();
    return;
  }
  const target = resolveStatic(url.pathname, config);
  if (!target) throw new HttpError(404, 'Not found.');
  let stat;
  try {
    stat = fs.statSync(target.full);
  } catch {
    throw new HttpError(404, 'Not found.');
  }
  if (!stat.isFile()) throw new HttpError(404, 'Not found.');

  const headers = {
    'Content-Type': MIME[path.extname(target.full).toLowerCase()],
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  };
  if (target.app) headers['X-Robots-Tag'] = 'noindex, nofollow';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(target.full)
    .on('error', () => res.destroy())
    .pipe(res);
}

export function createApp(config) {
  const db = openDb(config.dbPath);
  const limiter = new LoginLimiter();
  const router = new Router();
  registerAccountRoutes(router, { db, config, limiter });
  registerInventoryRoutes(router, { db });
  registerCookbookRoutes(router, { db });
  registerApiKeyRoutes(router, { db });
  registerCertificateRoutes(router, { db });
  const handleMcp = createMcpHttpHandler({ db, limiter });

  purgeExpiredSessions(db);
  const purgeTimer = setInterval(() => purgeExpiredSessions(db), 60 * 60 * 1000);
  purgeTimer.unref();

  async function handleApi(req, res, url) {
    res.setHeader('Cache-Control', 'no-store');
    const match = router.match(req.method, url.pathname);
    if (!match) throw new HttpError(404, 'Not found.');
    if (match.methodNotAllowed) {
      res.setHeader('Allow', match.allow.join(', '));
      throw new HttpError(405, 'Method not allowed.');
    }
    const { route, params } = match;
    const mutating = MUTATING.has(req.method);
    if (mutating) checkSameOrigin(req);

    const token = parseCookies(req.headers.cookie).sid || '';
    const ctx = {
      req,
      res,
      url,
      db,
      params,
      token,
      ip: clientIp(req, config),
      user: null,
      body: undefined,
      json: (data, status = 200) => sendJson(res, status, data),
      csv: (name, text) =>
        sendText(res, 200, 'text/csv; charset=utf-8', text, { 'Content-Disposition': `attachment; filename="${name}"` }),
      // Binary download. `name` must already be a safe file name.
      file: (buffer, type, name) => {
        res.writeHead(200, {
          'Content-Type': type,
          'Content-Length': buffer.length,
          'Content-Disposition': `attachment; filename="${name}"`,
        });
        res.end(buffer);
      },
    };

    if (!route.options.public) {
      const user = getSessionUser(db, token);
      if (!user) throw new HttpError(401, 'Please sign in.');
      if (roleRank(user.role) < roleRank(route.options.min ?? 'viewer')) {
        throw new HttpError(403, 'Your role does not allow this.');
      }
      ctx.user = user;
    }
    // Most requests are small. A route that accepts a file declares a larger limit for itself only.
    if (mutating) ctx.body = await readJson(req, route.options.maxBody);
    await route.handler(ctx);
  }

  async function handle(req, res) {
    securityHeaders(res, config);
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendText(res, 400, 'text/plain; charset=utf-8', 'Bad request');
    }
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    const isMcp = url.pathname === '/mcp' || url.pathname === '/mcp/';
    try {
      if (isMcp) {
        res.setHeader('Cache-Control', 'no-store');
        await handleMcp(req, res, { ip: clientIp(req, config) });
      } else if (isApi) await handleApi(req, res, url);
      else serveStatic(req, res, url, config);
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return undefined;
      }
      const known = err instanceof HttpError;
      if (!known) console.error(err);
      const status = known ? err.status : 500;
      const message = known ? err.message : 'Something went wrong on the server.';
      if (status === 413) res.setHeader('Connection', 'close');
      if (isMcp) sendJson(res, status, { jsonrpc: '2.0', error: { code: status === 500 ? -32603 : -32000, message }, id: null });
      else if (isApi) sendJson(res, status, { error: message, fields: known ? err.fields : undefined });
      else sendText(res, status, 'text/plain; charset=utf-8', message);
    }
    return undefined;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      res.destroy();
    });
  });

  return {
    server,
    db,
    close() {
      clearInterval(purgeTimer);
      limiter.close();
      return new Promise((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}
