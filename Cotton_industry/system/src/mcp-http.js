import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { verifyApiKey } from './apikeys.js';
import { HttpError, readJson } from './http.js';
import { PUBLIC_ACCESS, createMcpServer } from './mcp.js';

const MAX_BAD_KEYS = 10; // failed key attempts per address per 15 minutes

function rpcError(res, status, code, message, headers = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * HTTP endpoint for MCP (Streamable HTTP, stateless).
 *
 *   No Authorization header        -> public catalogue tools
 *   Authorization: Bearer cmk_...  -> private inventory tools, if the key is valid
 *   Header present but key invalid -> 401 (never silently downgraded to public)
 *
 * Keys are only accepted in the header, never in the URL, so they do not end up in access logs.
 */
export function createMcpHttpHandler({ db, limiter }) {
  return async function handleMcp(req, res, { ip }) {
    if (req.method !== 'POST') {
      // Stateless server: no standalone event stream and no session to delete.
      return rpcError(res, 405, -32000, 'Method not allowed. Send MCP messages with POST.', { Allow: 'POST' });
    }

    // Browsers send Origin. Refuse pages from other sites (DNS rebinding protection, required by the MCP spec).
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch {
        /* rejected below */
      }
      if (host !== req.headers.host) return rpcError(res, 403, -32000, 'Origin not allowed.');
    }

    let access = PUBLIC_ACCESS;
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      const limitKey = `mcp-key:${ip}`;
      const wait = limiter.retryAfter(limitKey, MAX_BAD_KEYS);
      if (wait > 0) {
        return rpcError(res, 429, -32000, `Too many invalid keys. Try again in ${Math.ceil(wait / 60)} minute(s).`, { 'Retry-After': String(wait) });
      }
      const match = /^Bearer\s+(\S+)$/i.exec(authorization);
      const key = match ? verifyApiKey(db, match[1]) : null;
      if (!key) {
        limiter.fail(limitKey);
        return rpcError(res, 401, -32001, 'Invalid or revoked API key.', { 'WWW-Authenticate': 'Bearer realm="whitefield-cotton-mcp"' });
      }
      access = { level: 'private', canSeeCosts: key.canSeeCosts, keyName: key.name };
    }

    let body;
    try {
      body = await readJson(req, 64 * 1024);
    } catch (err) {
      if (err instanceof HttpError) return rpcError(res, err.status, err.status === 400 ? -32700 : -32600, err.message);
      throw err;
    }

    // One server and transport per request: each request can carry a different key, so nothing is shared.
    const server = createMcpServer(db, access);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
    return undefined;
  };
}
