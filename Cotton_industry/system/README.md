# Whitefield Cotton: inventory and cookbook system

One small program that does three things:

- Serves the public website (the pages in the folder above this one).
- Gives your staff a private system at `/app/` to manage **inventory** and a **cookbook**.
- Shows the cookbook entries you mark **Public** on the website's Cookbook page. **Private** entries stay inside the staff system.

It needs Node.js 22.13 or newer and no separate database server. Data is stored in one file, `data/cotton.db`. Run `npm install` once to fetch the MCP library (the only dependency, plus `zod`).

## Start it

Open a terminal in this `system` folder.

```
npm install              # once
npm run create-admin     # asks for a username, name and password (typing is hidden)
npm run seed-demo        # optional: loads sample items and cookbook entries to look around
npm start
```

Then open:

- Public website: <http://localhost:3000/>
- Public cookbook: <http://localhost:3000/cookbook.html>
- Staff system: <http://localhost:3000/app/>

Press `Ctrl+C` to stop. To use another port: `$env:PORT=3001; npm start` (PowerShell).

Remove the sample data before real use. The simplest way is to delete `data/cotton.db` and run `create-admin` again, before you have entered real data.

## What staff can do

**Inventory**

- Items have a SKU, category, unit (kg, bale, m, tonne...), location, reorder level and optional unit cost.
- Stock is never typed in directly. Every change is a recorded movement: **received**, **issued**, or a **stock count** (you enter what you physically counted, and the system records the difference with a reason).
- The ledger cannot be edited. A mistake is fixed with a new movement, so there is always a trail.
- Issuing more than is on hand is refused.
- Items at or below their reorder level show as **Low stock**. The dashboard lists what needs attention.
- Items you no longer use can be archived. Their history is kept.
- Inventory and movements can be exported to CSV (opens in Excel).

**Cookbook**

- An entry has a title, category, summary, guide text, tags and **internal notes**.
- **Visibility** is Private (default) or Public.
- The website shows only the title, category, summary, tags and guide text of Public entries. Internal notes are never sent to the website, even for public entries.
- The editor shows a live preview of what visitors would see and asks you to confirm before anything is published.
- Text formatting: a blank line starts a paragraph, `## ` makes a heading, `- ` a bullet, `1. ` a numbered step.

## Roles

| Role | Inventory | Cookbook | Users and activity log |
| --- | --- | --- | --- |
| Viewer | Read only | Read everything (including private) | No |
| Staff | Add and edit items, record stock | Create and edit **private** entries | No |
| Admin | Same as staff, plus listing items in the public catalogue | Everything, including publishing, editing public entries and deleting | Yes, and API keys |

Certificates follow the same pattern: viewers can download them, staff can upload private ones, and admins publish and delete.

Only admins can publish, because a public entry is visible to the whole internet. The same applies to listing an item in the public catalogue, making a certificate public, and creating API keys. To change the cookbook rule, edit the checks in `src/cookbook.js`.

Manage people on the **Users** page, or from the terminal:

```
npm run create-user -- sam --role staff
npm run reset-password -- sam
npm run list-users
```

## Connecting other applications (MCP)

The system includes a read-only [MCP](https://modelcontextprotocol.io) server, so other applications (for example your sales and buyer/seller finder app, or an AI assistant) can read the inventory. It can never change anything.

There are two ways to connect, with the same tools:

- **HTTP:** `http://localhost:3000/mcp` (use your HTTPS address once deployed). Best for another server-side application.
- **stdio:** `npm run mcp`. Best for apps that launch the server themselves, such as Claude Desktop or Kiro.

### What an application can see

| | No key | With an API key |
| --- | --- | --- |
| Tools | `search_catalogue`, `get_catalogue_item` | Those two, plus `search_inventory`, `get_inventory_item`, `check_availability`, `list_low_stock`, `inventory_summary` |
| Resources | `cotton://catalogue` | Also `cotton://inventory` |
| Items visible | Only items an admin has **listed in the public catalogue** | All active items (archived ones only on request), or only the key's selected items |
| Per item | Code, name, category, unit, and `in_stock` / `low_stock` / `out_of_stock` | Exact quantity on hand, reorder level, location, status |
| Unit cost and stock value | Never | Only if the key was created with cost access |
| Item notes | Never | Never |
| Certificates | Public, unexpired ones only | All of them, each marked expired or not |
| Certificate tools and resources | `list_certificates`, `get_certificate_file`, `cotton://certificates/{id}` | Same |

Items are **not** in the public catalogue until an admin ticks "Show in the public catalogue" on the item. Only admins can change this.

`check_availability` takes order lines, for example `[{"sku": "YRN-C30", "quantity": 2000}]`, and returns for each line whether it can be filled and the shortfall. "Available" means on hand: open orders and reservations are not tracked here.

### Certificates

Staff upload the company's certificates once, in the **Certificates** screen, and applications then request them through MCP.

- **Uploading:** give the certificate a name, who issued it, an optional number and expiry date, and attach a PDF, PNG or JPEG of up to 5 MB. The file type is checked from the file's contents, so a renamed web page or program is refused.
- **Who can request it:** each certificate is **Private** (default; applications with an API key) or **Public** (any application). Only admins can make one public or change a public one, and only admins can delete.
- **Expiry:** once the "valid until" date has passed, the certificate is no longer given to applications without a key. Applications with a key still receive it, marked `expired: true`. A certificate with no date never expires.
- **What an application receives:** `list_certificates` returns the name, issuer, number, dates, file type, size and a SHA-256 checksum. The document itself comes from `get_certificate_file` (as an embedded file) or by reading the resource `cotton://certificates/{id}`. The checksum lets the application confirm it received the exact file.
- **Replacing a file:** the document cannot be swapped in place. Upload a new certificate and delete the old one.
- **Storage:** documents are stored inside the database, so `npm run backup` includes them. Files are stored as uploaded and are never opened or run by the server. Downloads in the staff screen always save to disk instead of opening in the browser.

The system stores and serves whatever you upload. It does not check with the issuing body that a certificate is genuine, so only upload documents you hold.

### Creating a key

1. Sign in as an admin and open **API keys**.
2. Choose **Create key** and name the application.
3. Choose which items it can read. **Selected items only** (the default) takes a list of item codes, for example `YRN-C30, RAW-MED-27`. **All items** gives every active item.
4. Decide whether it may see costs.
5. Copy the key now. It starts with `cmk_` and is shown only once. If it is lost, revoke it and create another.
6. Give the key to the application as a secret setting, not in code.

A key for selected items:

- sees only those items in `search_inventory`, `get_inventory_item`, `check_availability`, `list_low_stock`, `inventory_summary` and `cotton://inventory`. Any other item answers exactly like one that does not exist.
- sees **public certificates only**, because certificates cover the whole company rather than single items.
- still sees the public catalogue, like any caller.
- reads nothing if its list is empty.

Use **Edit items** on the key to change its list. The change applies from the application's next request. A key's type (selected or all items) is fixed when it is created. Keys made before this feature read all items, as before.

Create one key per application, so you can revoke each on its own. Revoking takes effect immediately, including for running stdio sessions.

### Calling from code

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const client = new Client({ name: 'sales-finder', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL('https://YOUR-HOST/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.COTTON_MCP_KEY}` } }, // leave out for public access
  }),
);
const result = await client.callTool({ name: 'check_availability', arguments: { lines: [{ sku: 'YRN-C30', quantity: 2000 }] } });
console.log(result.structuredContent);
```

### Using it from Claude Desktop, Kiro or another local app (stdio)

Add this to the app's MCP settings, replacing the path with the real location on your computer. Leave out `env` for public access only.

```json
{
  "mcpServers": {
    "whitefield-inventory": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "C:/path/to/Cotton_industry/system/src/mcp-stdio.js"],
      "env": { "COTTON_MCP_KEY": "cmk_your_key_here" }
    }
  }
}
```

The stdio server reads the same database file as the main system, so it must run on the same computer. If the key is wrong or revoked it refuses to start, rather than quietly falling back to public access.

### Things to know

- A request with a wrong or revoked key gets `401`. It is never treated as public access, so a typo is noticed.
- Keys are accepted only in the `Authorization: Bearer` header, never in the URL.
- Ten wrong keys from one address in 15 minutes pauses key checks from that address.
- Browsers on other websites are refused (no CORS), so call it from a server, not from a web page.
- The server is stateless: no sessions, and each request is judged on its own key.
- Supported protocol versions: 2025-11-25 and earlier, which is what current MCP libraries use. The newest draft revision (2026-07-28) removes the initialize handshake. No official SDK supports it yet, so a client that speaks only that revision is told which versions are supported. When the SDK adds it, update the pinned `@modelcontextprotocol/sdk` version and run `npm test`.
- The only runtime dependencies are the official MCP SDK and `zod`, both pinned. Run `npm audit` from time to time.

## Backups

```
npm run backup
```

This writes a dated copy of the database to `data/backups/`. Run it regularly and copy the files somewhere else. The `data` folder is excluded from git.

## Putting it on the internet

By default the system listens on this computer only. Before letting other people reach it:

1. Put it behind **HTTPS** (for example a reverse proxy such as Caddy or nginx, or a hosting platform that provides it). Passwords and session cookies must not travel over plain HTTP.
2. Set `NODE_ENV=production`. This marks cookies as HTTPS-only and enables HSTS.
3. Set `HOST=0.0.0.0` (or the address to listen on), and `TRUST_PROXY=1` **only** if a proxy you control sits in front, so login rate limits see the real client address.
4. Keep `data/` out of any folder a web server serves directly. The built-in server only serves the website folders and `web/`, never `src/` or `data/`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on |
| `HOST` | `127.0.0.1` | Address to listen on |
| `COTTON_DB` | `data/cotton.db` | Database file |
| `SESSION_HOURS` | `12` | How long a sign-in lasts |
| `NODE_ENV` | | `production` enables Secure cookies and HSTS |
| `TRUST_PROXY` | | `1` to read the client address from `X-Forwarded-For` |

## Security measures in place

- Passwords are hashed with scrypt. A password is never stored or logged.
- Sessions are random tokens stored hashed on the server, in `HttpOnly` `SameSite=Strict` cookies, and end after 12 hours, on sign-out, on password reset or when an account is disabled.
- Five wrong passwords for one username from one address, or 30 from one address, lock sign-in for 15 minutes. Unknown usernames and wrong passwords give the same answer.
- Writes must be JSON from this site, which blocks cross-site form posts.
- All database access uses bound parameters. Page content is built with `textContent`, never `innerHTML`, and a Content-Security-Policy blocks inline scripts.
- Private entries answer the public API exactly like missing ones (404). The public output is an explicit list of allowed fields.
- Exports neutralise spreadsheet formulas (a cell starting with `=` is stored as text).
- API keys are 256-bit random values. Only a SHA-256 hash is stored, so a copy of the database does not reveal working keys.
- The MCP server builds its output field by field, so a new database column can not reach other applications by accident.
- Important actions (sign-ins, publishing, listing items, creating and revoking keys, user changes, deletes) go to the activity log.

## Tests

```
npm test
```

The tests cover sign-in and lockout, role limits, stock arithmetic (including simultaneous issues), CSV safety, the public/private boundary, and attempts to read files outside the website folders. The MCP tests use the official MCP client over both HTTP and stdio, and check that public callers never receive quantities, costs, locations or notes, that revoked keys stop working at once, and that private or expired certificates are never served to callers without a key. The certificate tests also cover rejected file types, the size limit, and documents arriving byte for byte.

## Current limits

- Each item has one quantity and a free-text location. Stock per warehouse is not tracked separately.
- The website's "Request a quote" form still opens the visitor's email app. It does not store enquiries in this system.
- Sign-in lockouts are kept in memory, so they reset when the server restarts.
- One server process with a local SQLite file suits a single site and a team of staff. It is not built for many servers.
- The MCP server is read-only. Reserving stock for an order, or recording a sale from another application, is not included.
- Certificates are company-wide. They are not attached to individual products.
- Documents are sent to applications whole (up to about 7 MB once encoded), so they suit server-side applications better than chat assistants.
- API keys do not expire on their own. Revoke keys you no longer need.
- A key's item list is set by item code. Items added later are not included until an admin adds them to the list.

## Folder guide

```
system/
  src/        server code (app.js, auth.js, inventory.js, cookbook.js, accounts.js, cli.js, db.js ...)
              MCP: mcp.js (tools), mcp-http.js (the /mcp endpoint), mcp-stdio.js, apikeys.js, certificates.js
  web/        the staff screens (served at /app/)
  test/       automated tests
  data/       created on first run: the database and backups (never served, never committed)
../cookbook.html, ../js/cookbook.js, ../js/richtext.js   the public cookbook page
```
