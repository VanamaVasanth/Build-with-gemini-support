import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';
import { certificateUri, isExpired, listCertificates, loadCertificate } from './certificates.js';
import { ITEM_CATEGORIES } from './db.js';
import { stockStatus } from './inventory.js';
import { escapeLike } from './validate.js';

/**
 * Read-only MCP server for the inventory.
 *
 * Two access levels, decided by the caller's API key:
 *   public  (no key)    the public catalogue only: items an admin has listed, with name, category, unit and
 *                       in/low/out-of-stock. Never quantities, costs, locations or notes.
 *   private (valid key) exact stock, availability checks, low-stock list and summary. Costs only if the key
 *                       was created with cost access.
 *
 * Output is built field by field (never by spreading a database row), so a new column can not leak by accident.
 */

export const PUBLIC_ACCESS = Object.freeze({ level: 'public', canSeeCosts: false });

const SERVER_INFO = { name: 'whitefield-cotton-inventory', version: '1.0.0' };

const INSTRUCTIONS =
  'Read-only access to the Whitefield Cotton Co. inventory (raw cotton, yarn, fabric and cottonseed products). ' +
  'Without an API key you can browse the public catalogue: items offered for sale and whether they are in stock. ' +
  'With a valid API key you can also read exact quantities, check whether an order can be fulfilled, and list items running low. ' +
  'Quantities are totals on hand. Open orders and reservations are not tracked, so "available" means "on hand". ' +
  'The company\'s certificates (quality, sustainability and similar) can be listed and downloaded as documents: ' +
  'without a key you get the public, unexpired ones; with a key you get all of them, each marked expired or not. ' +
  'A key can be limited to selected items. Such a key sees only those items, and public certificates only.';

const AVAILABILITY = { ok: 'in_stock', low: 'low_stock', out: 'out_of_stock' };
const availabilityOf = (row) => AVAILABILITY[stockStatus(row)];
const round2 = (n) => Math.round(n * 100) / 100;
const AVAILABILITY_VALUES = ['in_stock', 'low_stock', 'out_of_stock'];

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

// ---------- Shaping rows for each audience ----------

function publicItem(row) {
  return {
    sku: row.sku,
    name: row.name,
    category: row.category,
    unit: row.unit,
    availability: availabilityOf(row),
  };
}

function privateItem(row, access) {
  const out = {
    sku: row.sku,
    name: row.name,
    category: row.category,
    unit: row.unit,
    quantity_on_hand: row.quantity,
    reorder_level: row.reorder_level,
    stock_status: availabilityOf(row),
    location: row.location,
    listed_in_public_catalogue: row.public_listing === 1,
    archived: row.archived === 1,
    updated_at: row.updated_at,
  };
  if (access.canSeeCosts) {
    out.unit_cost = row.unit_cost;
    out.stock_value = row.unit_cost === null ? null : round2(row.quantity * row.unit_cost);
  }
  return out;
}

// ---------- Queries ----------

const FETCH_CAP = 1000;

// A scoped key reads only the items listed for it. The list is read on every query, never cached.
const IN_SCOPE = 'id IN (SELECT item_id FROM api_key_items WHERE key_id = ?)';

function findItems(db, { query, category, availability, publicOnly = false, includeArchived = false, searchLocation = false, scopeKeyId = null }) {
  const where = [];
  const params = [];
  if (!includeArchived) where.push('archived = 0');
  if (publicOnly) where.push('public_listing = 1');
  if (scopeKeyId !== null) {
    where.push(IN_SCOPE);
    params.push(scopeKeyId);
  }
  if (category) {
    where.push('category = ?');
    params.push(category);
  }
  if (query) {
    const like = `%${escapeLike(query)}%`;
    const fields = searchLocation ? ['sku', 'name', 'location'] : ['sku', 'name'];
    where.push(`(${fields.map((f) => `${f} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...fields.map(() => like));
  }
  const sql = `SELECT * FROM items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY name COLLATE NOCASE LIMIT ${FETCH_CAP}`;
  const rows = db.prepare(sql).all(...params);
  return availability ? rows.filter((r) => availabilityOf(r) === availability) : rows;
}

function findBySku(db, sku, { publicOnly = false, scopeKeyId = null } = {}) {
  const row = scopeKeyId === null
    ? db.prepare('SELECT * FROM items WHERE sku = ?').get(sku)
    : db.prepare(`SELECT * FROM items WHERE sku = ? AND ${IN_SCOPE}`).get(sku, scopeKeyId);
  if (!row) return null;
  if (publicOnly && (row.public_listing !== 1 || row.archived === 1)) return null;
  return row;
}

// ---------- Tools ----------

function registerPublicTools(server, db) {
  server.registerTool(
    'search_catalogue',
    {
      title: 'Search the public catalogue',
      description:
        'Search products Whitefield Cotton Co. offers for sale. Returns name, category, unit and availability ' +
        '(in_stock, low_stock or out_of_stock). Does not return quantities or prices. Use it to find out what is on offer.',
      inputSchema: {
        query: z.string().trim().max(100).optional().describe('Text to look for in the product code or name, for example "combed" or "Ne 30".'),
        category: z.enum(ITEM_CATEGORIES).optional().describe('Only products in this category.'),
        availability: z.enum(AVAILABILITY_VALUES).optional().describe('Only products with this availability.'),
        limit: z.number().int().min(1).max(100).default(25).describe('Maximum number of products to return.'),
      },
      annotations: READ_ONLY,
    },
    async ({ query, category, availability, limit }) => {
      const all = findItems(db, { query, category, availability, publicOnly: true });
      return ok({ total_matches: all.length, returned: Math.min(all.length, limit), items: all.slice(0, limit).map(publicItem) });
    },
  );

  server.registerTool(
    'get_catalogue_item',
    {
      title: 'Get one public catalogue item',
      description: 'Get a single product from the public catalogue by its SKU (product code).',
      inputSchema: { sku: z.string().trim().min(1).max(40).describe('The product code, for example "YRN-C30".') },
      annotations: READ_ONLY,
    },
    async ({ sku }) => {
      const row = findBySku(db, sku, { publicOnly: true });
      // Unlisted and non-existent items give the same answer, so the catalogue can not be used to probe for hidden SKUs.
      return row ? ok({ item: publicItem(row) }) : fail(`No product with SKU "${sku}" is listed in the public catalogue.`);
    },
  );

  server.registerResource(
    'public-catalogue',
    'cotton://catalogue',
    {
      title: 'Public catalogue',
      description: 'Every product listed for sale, with availability. No quantities or prices.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const items = findItems(db, { publicOnly: true }).map(publicItem);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ count: items.length, items }) }] };
    },
  );
}

function registerPrivateTools(server, db, access) {
  // Out-of-scope items answer exactly like items that do not exist.
  const scopeKeyId = access.scoped ? access.keyId : null;
  // If the key was revoked while a long-lived connection (stdio) is open, stop answering.
  const guarded = (handler) => async (args) => {
    if (access.recheck && !access.recheck()) return fail('This API key is no longer valid. It may have been revoked.');
    return handler(args);
  };

  server.registerTool(
    'search_inventory',
    {
      title: 'Search inventory (private)',
      description:
        'Search the full inventory with exact quantities on hand, reorder levels and locations. ' +
        'Use status to find items that are low or out of stock.',
      inputSchema: {
        query: z.string().trim().max(100).optional().describe('Text to look for in the SKU, name or location.'),
        category: z.enum(ITEM_CATEGORIES).optional().describe('Only items in this category.'),
        status: z.enum(['any', ...AVAILABILITY_VALUES]).default('any').describe('Filter by stock status.'),
        include_archived: z.boolean().default(false).describe('Also return archived (discontinued) items.'),
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum number of items to return.'),
      },
      annotations: READ_ONLY,
    },
    guarded(async ({ query, category, status, include_archived, limit }) => {
      const all = findItems(db, {
        query,
        category,
        availability: status === 'any' ? undefined : status,
        includeArchived: include_archived,
        searchLocation: true,
        scopeKeyId,
      });
      return ok({ total_matches: all.length, returned: Math.min(all.length, limit), items: all.slice(0, limit).map((r) => privateItem(r, access)) });
    }),
  );

  server.registerTool(
    'get_inventory_item',
    {
      title: 'Get one inventory item (private)',
      description: 'Get one item by SKU with its exact quantity on hand, reorder level and location.',
      inputSchema: { sku: z.string().trim().min(1).max(40).describe('The product code, for example "YRN-C30".') },
      annotations: READ_ONLY,
    },
    guarded(async ({ sku }) => {
      const row = findBySku(db, sku, { scopeKeyId });
      return row ? ok({ item: privateItem(row, access) }) : fail(`No item with SKU "${sku}".`);
    }),
  );

  server.registerTool(
    'check_availability',
    {
      title: 'Check whether an order can be filled (private)',
      description:
        'Check one or more order lines against stock on hand. For each line returns whether the quantity is available and ' +
        'any shortfall. "Available" means on hand: open orders and reservations are not tracked. List each SKU once.',
      inputSchema: {
        lines: z
          .array(
            z.object({
              sku: z.string().trim().min(1).max(40).describe('Product code.'),
              quantity: z.number().positive().max(1e9).describe('Quantity wanted, in the item\'s own unit (see "unit" in the result).'),
            }),
          )
          .min(1)
          .max(50)
          .describe('The order lines to check.'),
      },
      annotations: READ_ONLY,
    },
    guarded(async ({ lines }) => {
      const seen = new Set();
      for (const line of lines) {
        const key = line.sku.toLowerCase();
        if (seen.has(key)) return fail(`SKU "${line.sku}" appears more than once. Combine the quantities into one line.`);
        seen.add(key);
      }
      const results = lines.map((line) => {
        const row = findBySku(db, line.sku, { scopeKeyId });
        if (!row) {
          return { sku: line.sku, status: 'not_found', requested: line.quantity, available: false };
        }
        const onHand = row.quantity;
        const enough = row.archived !== 1 && onHand >= line.quantity;
        return {
          sku: row.sku,
          name: row.name,
          unit: row.unit,
          requested: line.quantity,
          on_hand: onHand,
          available: enough,
          shortfall: enough ? 0 : Math.round((line.quantity - onHand) * 1000) / 1000,
          status: row.archived === 1 ? 'archived' : enough ? 'ok' : 'insufficient',
        };
      });
      return ok({ all_available: results.every((r) => r.available), lines: results });
    }),
  );

  server.registerTool(
    'list_low_stock',
    {
      title: 'List items running low (private)',
      description: 'List items that are out of stock or at or below their reorder level, most urgent first.',
      inputSchema: { limit: z.number().int().min(1).max(100).default(25).describe('Maximum number of items to return.') },
      annotations: READ_ONLY,
    },
    guarded(async ({ limit }) => {
      const low = findItems(db, { scopeKeyId }).filter((r) => stockStatus(r) !== 'ok');
      const urgency = (r) => (r.quantity <= 0 ? -1 : r.quantity / (r.reorder_level || 1));
      low.sort((a, b) => urgency(a) - urgency(b));
      return ok({ total_matches: low.length, returned: Math.min(low.length, limit), items: low.slice(0, limit).map((r) => privateItem(r, access)) });
    }),
  );

  server.registerTool(
    'inventory_summary',
    {
      title: 'Inventory summary (private)',
      description: 'Counts of active items by stock status and category. Includes stock value only if this key has cost access.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    guarded(async () => {
      const rows = findItems(db, { scopeKeyId });
      const byCategory = new Map();
      const counts = { in_stock: 0, low_stock: 0, out_of_stock: 0 };
      let value = 0;
      for (const r of rows) {
        counts[availabilityOf(r)] += 1;
        const entry = byCategory.get(r.category) ?? { category: r.category, items: 0, value: 0 };
        entry.items += 1;
        if (r.unit_cost !== null) {
          entry.value += r.quantity * r.unit_cost;
          value += r.quantity * r.unit_cost;
        }
        byCategory.set(r.category, entry);
      }
      const categories = [...byCategory.values()].sort((a, b) => a.category.localeCompare(b.category)).map((c) => {
        const out = { category: c.category, items: c.items };
        if (access.canSeeCosts) out.stock_value = round2(c.value);
        return out;
      });
      const summary = { active_items: rows.length, ...counts, by_category: categories };
      if (access.canSeeCosts) summary.total_stock_value = round2(value);
      return ok(summary);
    }),
  );

  server.registerResource(
    'inventory',
    'cotton://inventory',
    {
      title: 'Full inventory (private)',
      description: 'Every active item with exact quantities. Needs an API key.',
      mimeType: 'application/json',
    },
    async (uri) => {
      if (access.recheck && !access.recheck()) throw new Error('This API key is no longer valid.');
      const items = findItems(db, { searchLocation: true, scopeKeyId }).map((r) => privateItem(r, access));
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ count: items.length, items }) }] };
    },
  );
}

// ---------- Certificates ----------

function certificateMeta(row, access) {
  const out = {
    id: row.id,
    title: row.title,
    issuer: row.issuer,
    certificate_number: row.certificate_number,
    valid_until: row.valid_until,
    expired: isExpired(row.valid_until),
    file_type: row.mime_type,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    resource_uri: certificateUri(row.id),
  };
  // Public callers only ever receive public certificates, so the field would tell them nothing.
  if (access.level === 'private') out.visibility = row.visibility;
  return out;
}

function registerCertificateTools(server, db, access) {
  // Certificates are company-wide, not per item, so a key limited to selected items gets public ones only.
  const publicOnly = access.level !== 'private' || access.scoped === true;
  // A key revoked while a long-lived stdio session is open stops working straight away.
  const keyStillValid = () => publicOnly || !access.recheck || access.recheck();
  const REVOKED = 'This API key is no longer valid. It may have been revoked.';

  server.registerTool(
    'list_certificates',
    {
      title: 'List certificates',
      description:
        'List the company\'s certificates (for example quality or sustainability certificates): title, issuing body, ' +
        'certificate number, expiry date and whether it has expired. Each has a sha256 checksum and a resource_uri. ' +
        'Read that resource, or call get_certificate_file, to obtain the document itself.',
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      if (!keyStillValid()) return fail(REVOKED);
      const rows = listCertificates(db, { publicOnly });
      return ok({ count: rows.length, certificates: rows.map((r) => certificateMeta(r, access)) });
    },
  );

  server.registerTool(
    'get_certificate_file',
    {
      title: 'Get a certificate document',
      description:
        'Get one certificate as a file (PDF, PNG or JPEG), returned as an embedded resource. The file can be several MB, ' +
        'so use this when you need to forward or attach the document, not just to check details. Use list_certificates first to find the id.',
      inputSchema: { id: z.number().int().positive().describe('The certificate id from list_certificates.') },
      annotations: READ_ONLY,
    },
    async ({ id }) => {
      if (!keyStillValid()) return fail(REVOKED);
      const row = loadCertificate(db, id, { publicOnly });
      // Missing, private and expired certificates give the same answer to a public caller.
      if (!row) return fail(`No certificate with id ${id} is available.`);
      const meta = certificateMeta(row, access);
      return {
        content: [
          { type: 'text', text: JSON.stringify(meta) },
          { type: 'resource', resource: { uri: meta.resource_uri, mimeType: row.mime_type, blob: Buffer.from(row.data).toString('base64') } },
        ],
        structuredContent: meta,
      };
    },
  );

  server.registerResource(
    'certificate',
    new ResourceTemplate('cotton://certificates/{id}', {
      list: async () => {
        if (!keyStillValid()) return { resources: [] };
        return {
          resources: listCertificates(db, { publicOnly }).map((r) => ({
            uri: certificateUri(r.id),
            name: r.title,
            description: `${r.issuer}${r.valid_until ? `, valid until ${r.valid_until}` : ''}`,
            mimeType: r.mime_type,
          })),
        };
      },
    }),
    { title: 'Certificate document', description: 'A certificate as a PDF or image file.' },
    async (uri, variables) => {
      const raw = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!keyStillValid()) throw new McpError(ErrorCode.InvalidParams, REVOKED);
      const row = /^\d{1,12}$/.test(String(raw)) ? loadCertificate(db, Number(raw), { publicOnly }) : null;
      if (!row) throw new McpError(ErrorCode.InvalidParams, 'Certificate not found.');
      return { contents: [{ uri: uri.href, mimeType: row.mime_type, blob: Buffer.from(row.data).toString('base64') }] };
    },
  );
}

/**
 * Build an MCP server for one caller.
 * `access` is PUBLIC_ACCESS, or { level: 'private', canSeeCosts, keyName, keyId, scoped, recheck? } (see accessForKey).
 * Tools the caller may not use are not registered at all, so they do not appear in tools/list.
 */
export function createMcpServer(db, access = PUBLIC_ACCESS) {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });
  registerPublicTools(server, db);
  registerCertificateTools(server, db, access);
  if (access.level === 'private') registerPrivateTools(server, db, access);
  return server;
}
