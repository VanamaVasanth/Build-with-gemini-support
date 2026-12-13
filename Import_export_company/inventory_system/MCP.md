# Inventory MCP server

A read-only [MCP](https://modelcontextprotocol.io) server for the inventory. Other applications, such as the new sales application, connect to it to read inventory without touching the database or the REST API.

| Caller | What it can do |
| --- | --- |
| **No key** | Read **public** cookbook entries and **public certificates**. Nothing else. |
| **Valid private key** | Everything above, plus **private certificates**, and check inventory: products, stock, lots, low stock, expiring lots, warehouses. |
| **Wrong, revoked or expired key** | Refused with HTTP 401. It is not quietly downgraded to public access, so a broken app fails loudly. |

No tool can change anything. All twelve are marked read-only, and tests confirm stock and lots are unchanged after calling every tool. Private cookbook entries are never available through MCP, even with a key.

This server reads the same database as the REST API (`DATABASE_URL`). It does not call the REST API.

## 1. Create a private key

```powershell
python -m app.cli create-api-key --name sales-app --days 90
```

The key (it starts with `mtk_`) is printed once. Only a SHA-256 hash is stored, so it cannot be recovered. If it is lost, create a new one and revoke the old one.

```powershell
python -m app.cli list-api-keys          # names, status and the first characters of each key, never the keys
python -m app.cli revoke-api-key --id 2  # stops working at once, even on a running server
```

Give one key to each application, so you can revoke one without affecting the others. The key belongs in the application's **server-side** configuration. Never put it in browser or mobile code, chat messages or source control.

## 2. Run the server

**HTTP**, for applications that connect over the network (several can connect at once):

```powershell
python -m app.mcp_server --transport http --port 8001
```

The endpoint is `http://127.0.0.1:8001/mcp`, with a health check at `/health`. By default it listens only on your own machine.

**stdio**, for an application that starts the server itself as a child process:

```powershell
python -m app.mcp_server
```

Over stdio the key comes from the `MCP_API_KEY` environment variable of that process. It is checked at startup, and the server refuses to start if the key is invalid. With no `MCP_API_KEY` it runs with public access only.

## 3. Connect an application

**HTTP.** Send the key on every request, in either header:

```
Authorization: Bearer mtk_...
X-API-Key: mtk_...
```

`examples/sales_app_client.py` is a complete working client built on the official Python SDK:

```powershell
$env:INVENTORY_MCP_URL = "http://127.0.0.1:8001/mcp"
$env:INVENTORY_MCP_KEY = "mtk_..."
python examples/sales_app_client.py
```

**stdio.** Most MCP clients take a command, its arguments and environment variables. Use absolute paths, because the client may start the server from a different folder:

```json
{
  "mcpServers": {
    "inventory": {
      "command": "C:\\...\\inventory_system\\.venv\\Scripts\\python.exe",
      "args": ["-m", "app.mcp_server"],
      "env": {
        "PYTHONPATH": "C:\\...\\inventory_system",
        "DATABASE_URL": "sqlite:///C:/.../inventory_system/inventory.db",
        "MCP_API_KEY": "mtk_..."
      }
    }
  }
}
```

I tested both transports with the official MCP Python client. I have not tested specific desktop apps, so check how yours expects its configuration.

## Tools

| Tool | Key needed | What it returns |
| --- | --- | --- |
| `whoami` | no | Your access level (`public` or `inventory_read`) and key name. Call it first to check a key works. |
| `search_public_cookbook` | no | Public guides, filtered by words, category or tag. |
| `get_public_cookbook_entry` | no | One public entry in full, by slug. |
| `list_certificates` | no (public ones) | The company's certificates: issuer, dates, validity and scope (company, product or lot). Filter by SKU, lot or type. Public only without a key. |
| `get_certificate` | no (public ones) | Details of one certificate. |
| `get_certificate_file` | no (public ones) | The document itself (PDF, PNG or JPEG) as an embedded resource, with its SHA-256. |
| `list_products` | **yes** | Active products with total stock. Filter by category, name or SKU, or in-stock only. |
| `get_product_stock` | **yes** | One product by SKU: the total, plus each lot that holds stock with origin, supplier, expiry date, quality specs and warehouses. |
| `find_available_lots` | **yes** | Lots with stock, filtered by SKU, category, minimum quantity or warehouse. Soonest-expiring first. |
| `get_low_stock` | **yes** | Products below their reorder level. |
| `get_expiring_lots` | **yes** | Lots that still hold stock and expire within N days, or already have. |
| `list_warehouses` | **yes** | Active warehouses and their codes. |

Quantities are decimal strings such as `"42.500"`, in the product's own unit (`metric_tons`, `kg` or `bales`).

## Certificates

Managers upload certificates through the REST API. Applications only read them through MCP. A certificate can cover the **whole company** (for example an ISO certificate), **one product**, or **one lot**.

**Upload** (needs a manager or admin login; see `/docs`, section "Certificates"):

```powershell
curl -X POST http://127.0.0.1:8000/certificates `
  -H "Authorization: Bearer <login token>" `
  -F "file=@iso22000.pdf" -F "title=ISO 22000" -F "certificate_type=food_safety" `
  -F "issuer=SGS" -F "certificate_number=F-100" -F "expiry_date=2027-03-31" `
  -F "visibility=public"
```

* Only **PDF, PNG and JPEG** are accepted, up to `CERTIFICATE_MAX_MB` (default 10). The type is decided from the file's content, so a renamed program or an HTML page is refused.
* Add `-F product_id=3` for a product certificate or `-F lot_id=5` for a lot certificate. Leave both out for the company.
* **New certificates are private.** Set `visibility=public` for the ones any application may read, or change it later with `PATCH /certificates/{id}`.
* `PATCH` with `{"is_active": false}` withdraws a certificate. It disappears from MCP at once. Expiry dates are enforced the same way.
* The `notes` field is internal and is never sent to applications.

**What applications see:**

| Certificate | No key | Valid key |
| --- | --- | --- |
| Public and valid | yes | yes |
| Public but expired | only with `include_expired=true`, marked `expired` | same |
| Private | **not found**, indistinguishable from one that does not exist | yes |
| Withdrawn | never | never |

A certificate is valid through its expiry date. Each result has a `status`, `days_until_expiry` and `scope`, so an application can tell what it is looking at before showing it to a buyer.

Asking for the certificates of a SKU returns those that apply to the product: company-wide ones, the product's own, and its lots'. Add `lot_number` to narrow the lot ones to a single lot. Without a key, an unknown SKU just returns an empty list, so nobody can discover which products you hold by probing. A **public** product or lot certificate does show that product's SKU and name (and the lot number) to anyone, so make one public only if that is fine.

**Files.** `get_certificate_file` returns the document base64-encoded inside an embedded resource, plus the details including its **SHA-256**. The server checks the file against that hash before sending, and refuses to send a file that is damaged or has been replaced on disk. A receiving application should check the hash too (the example client does).

The REST API and the MCP server must see the same files. Both use `CERTIFICATE_DIR`, so set it to the same absolute path if they start from different folders. Back that folder up along with the database.
## Using it for sales

The tools answer the stock side of "who to buy from and who to sell to":

* **Finding sellers:** `get_low_stock` lists what you are running short of. Each lot also records its `supplier` and `origin`, which shows who you have bought it from before.
* **Showing buyers the paperwork:** `list_certificates` with a `sku` and `lot_number` lists the certificates covering a lot (organic, halal, phytosanitary, inspection reports and so on). `get_certificate_file` fetches the document to send on.
* **Finding buyers:** `get_expiring_lots` lists stock to sell soon. `find_available_lots` with `min_quantity` shows whether you can fill a buyer's request, and from which lots and warehouses, with the quality specs to match against their requirements.

This system holds **no buyer or customer records and no prices**. The sales application needs its own source for those. The only seller information here is the free-text `supplier` on each lot. Stock is the quantity held in warehouses and is not reduced by orders that have not been recorded as shipped.

## Security notes

* **Use HTTPS beyond your own machine.** The key travels in a request header. Run the server behind a reverse proxy that provides HTTPS, listen only on localhost, and set `MCP_ALLOWED_HOSTS=mcp.example.com` so the proxy's host name is accepted. The server prints a warning if you bind to a public address.
* Requests from web pages are refused (no browser origins are allowed), and unexpected `Host` headers are refused, which blocks DNS-rebinding attacks. Server-side applications are not affected. Browser-based clients would need this relaxed deliberately.
* The server is stateless. Every request carries and proves its own key, so one caller can never inherit another's access.
* Each tool call is logged with the key's first characters (never the whole key) or `anonymous`. Logs go to stderr.
* Keys are 256 bits of randomness, so they cannot be guessed. The REST API's login tokens are not accepted as keys.

## Limits of this MVP

* One access level. Every key can read all inventory data. There are no per-key permissions, quotas or rate limits, so add rate limiting at the reverse proxy.
* Keys are managed from the command line, not through the REST API.
* Certificate files are stored on the server's disk, not in a cloud store, and are not scanned for malware. Their type is checked, but PDFs and images can still carry hostile content, so treat a downloaded file like any file from an outside source.
* A certificate file is sent whole, base64-encoded, so the 10 MB default limit also bounds each MCP response.
* The server needs access to the database. For an application on another machine, run the MCP server next to the database and let the application connect over HTTP. For more than light use, move to PostgreSQL.
* Tables are created automatically, but there are no migrations (see README).
