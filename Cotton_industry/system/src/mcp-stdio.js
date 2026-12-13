// MCP over stdio, for apps that launch the server themselves (Claude Desktop, Kiro, other local clients).
//
//   COTTON_MCP_KEY not set      -> public catalogue only
//   COTTON_MCP_KEY=cmk_...      -> private inventory tools
//
// IMPORTANT: stdout carries the protocol. Never write anything else to stdout in this file or the modules it uses.
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { accessForKey, verifyApiKey } from './apikeys.js';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { PUBLIC_ACCESS, createMcpServer } from './mcp.js';

const config = loadConfig();
const db = openDb(config.dbPath);

let access = PUBLIC_ACCESS;
const token = process.env.COTTON_MCP_KEY?.trim();
if (token) {
  const key = verifyApiKey(db, token);
  if (!key) {
    console.error('COTTON_MCP_KEY is not a valid, active API key. Create one in the staff system under "API keys".');
    process.exit(1);
  }
  // Long-lived process: re-check on every call so a revoked key stops working without a restart.
  access = accessForKey(key, { recheck: () => verifyApiKey(db, token) !== null });
  const scope = key.scoped ? ', selected items only' : '';
  console.error(`Whitefield Cotton MCP: private access as key "${key.name}"${key.canSeeCosts ? ' (costs visible)' : ''}${scope}.`);
} else {
  console.error('Whitefield Cotton MCP: public catalogue only. Set COTTON_MCP_KEY for full inventory access.');
}

const server = createMcpServer(db, access);
await server.connect(new StdioServerTransport());
process.stdin.on('close', () => process.exit(0));
