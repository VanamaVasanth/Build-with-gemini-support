import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The system folder (contains src/, web/, data/). */
export const SYSTEM_DIR = path.resolve(here, '..');
/** The public website folder (index.html, css/, js/, images/). */
export const SITE_DIR = path.resolve(SYSTEM_DIR, '..');

export function loadConfig(overrides = {}) {
  const env = process.env;
  const production = env.NODE_ENV === 'production';
  return {
    port: Number(env.PORT ?? 3000),
    // Listen on this machine only by default. Set HOST=0.0.0.0 to accept network connections
    // (do that only behind HTTPS, see README).
    host: env.HOST ?? '127.0.0.1',
    dbPath: env.COTTON_DB ?? path.join(SYSTEM_DIR, 'data', 'cotton.db'),
    sessionHours: Number(env.SESSION_HOURS ?? 12),
    // Cookies are marked Secure (HTTPS only) in production.
    secureCookies: production || env.COOKIE_SECURE === '1',
    // Trust X-Forwarded-For for the client IP. Only enable behind a reverse proxy you control.
    trustProxy: env.TRUST_PROXY === '1',
    siteDir: SITE_DIR,
    webDir: path.join(SYSTEM_DIR, 'web'),
    ...overrides,
  };
}
