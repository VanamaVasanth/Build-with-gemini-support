# Meridian Trade Co. inventory system

A FastAPI service with two parts:

* **Inventory**: products, warehouses, lots, stock movements and reports. Staff sign in to use it.
* **Cookbook**: guides, procedures and recipes. Each entry is `public` (anyone can read it, so the website can show it) or `private` (internal, login required).

It lives inside the company project but runs separately from the static website. Do not upload this folder to a static web host: it contains your `.env` and database. Deploy the website files and this service as two things.

Requires Python 3.11 or newer. Developed and tested on 3.12 with FastAPI 0.168, SQLAlchemy 2.0 and Pydantic 2.14.

## Run it

From this folder, in PowerShell (on macOS or Linux use `source .venv/bin/activate`):

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt

copy .env.example .env          # then set SECRET_KEY, see the comment inside

python -m app.cli create-user --username yourname --role admin    # asks for a password
python -m app.cli seed-catalogue                                  # adds the website's 17 products

uvicorn app.main:app --reload
```

Open <http://127.0.0.1:8000/docs>. Click **Authorize**, sign in, and every endpoint can be tried from that page. The tables are created on first start.

Run the tests with `pip install -r requirements-dev.txt` and then `pytest`.

## MCP server for other applications

`python -m app.mcp_server` runs a read-only [MCP](https://modelcontextprotocol.io) server so other applications can read the inventory and the company's certificates. Without a key an application sees only public cookbook entries and public certificates. With a private key (`python -m app.cli create-api-key --name my-app`) it can also read private certificates and check products, stock, lots, low stock and expiring lots. See **[MCP.md](MCP.md)** for setup, the tool list and a working client example.

## Who can do what

| Role | Can do |
| --- | --- |
| **staff** | Read everything, including private cookbook entries. Register lots. Receive, issue and transfer stock. |
| **manager** | Everything staff can, plus: create and edit products and warehouses, adjust stock after a count, write and publish cookbook entries, upload and manage certificates. |
| **admin** | Everything, plus create and manage users. |
| *anyone, no login* | Read **public** cookbook entries only. |

Passwords are at least 10 characters and stored as Argon2 hashes. A user's role and active flag are checked on every request, so disabling someone or changing their role takes effect immediately, even for a token they already hold.

## How inventory works

* A **product** has one unit (`metric_tons`, `kg` or `bales`), and every quantity of it is in that unit. The unit cannot change once the product has lots.
* A **lot** is one batch of a product, with its own origin, supplier, expiry date and quality data (`specs`, for example `{"moisture_pct": 13.5}`).
* **Stock** is the quantity of a lot in a warehouse. Create a lot, then `POST /stock/receipts` to put stock into it.
* Every change goes through a movement: receipt, issue, transfer or adjustment. Each one writes a row to the ledger (`GET /stock/movements`) with who did it and when. Nothing edits stock directly.
* Stock can never go negative. The balance check and the change are one database statement, so two people shipping the last tons at once cannot both succeed. A test runs 25 simultaneous issues against 10 tons and confirms exactly 10 succeed.
* Quantities have at most 3 decimal places and are exact. They are returned as strings such as `"12.500"` so no client loses precision.
* Receipts and transfers in are refused for inactive products and warehouses. Issues and transfers out are still allowed, so a retired warehouse can be emptied.
* Products and warehouses are deactivated, not deleted. Lots and movements are never deleted. This way the ledger always has something to point at.

Reports: `/reports/stock-summary`, `/reports/low-stock` (below a product's reorder level) and `/reports/expiring?days=30` (lots that still hold stock).

## Certificates

Managers and admins upload certificates (PDF, PNG or JPEG) with `POST /certificates`. A certificate covers the whole company, one product or one lot, and has an issuer, number, issue and expiry dates, and a type such as `food_safety`, `organic`, `halal`, `origin`, `phytosanitary` or `inspection`.

* **New certificates are private.** Set `visibility=public` for the ones applications may read without a key.
* Withdraw one with `PATCH /certificates/{id}` and `{"is_active": false}`. Delete it with `DELETE`, which also removes the file.
* Files are checked by their content, not their name, and limited to `CERTIFICATE_MAX_MB` (default 10). They are stored in `CERTIFICATE_DIR` under random names with a SHA-256 hash, and verified every time they are read.
* Applications request certificates through the MCP server. See [MCP.md](MCP.md#certificates).

## The cookbook

Entries are Markdown text with a title, summary, category and tags.

* **New entries are private.** Publishing is a deliberate step: set `"visibility": "public"` when creating, or later with `PATCH /cookbook/{id}`. Set it back to `private` to take an entry offline immediately.
* **Public** (`/public/cookbook`, no login): list with `q`, `category` and `tag` filters, `/categories`, and `/{slug}`. These routes add `visibility = public` themselves, ignore any attempt to ask for private entries, and return 404 for private ones so their existence is not revealed. Responses carry no ids, author or visibility fields, and are cacheable for 60 seconds.
* **Internal** (`/cookbook`, login): staff can read all entries, managers can create, edit and delete.
* An entry's web address (`slug`) is made from its title once and never changes after, so links already shared keep working.
* The body is returned exactly as stored. If the website renders it as Markdown or HTML, it must sanitise the result.

To show the cookbook on the website, fetch `/public/cookbook` from its JavaScript and put the website's address in `CORS_ORIGINS`. The website files themselves are unchanged.

## Endpoints

| Area | Endpoints |
| --- | --- |
| Auth | `POST /auth/token`, `GET /auth/me`, `POST /auth/change-password` |
| Users (admin) | `GET, POST /users`, `GET, PATCH /users/{id}` |
| Products | `GET, POST /products`, `GET, PATCH /products/{id}` |
| Warehouses | `GET, POST /warehouses`, `GET, PATCH /warehouses/{id}` |
| Lots | `GET, POST /lots`, `GET, PATCH /lots/{id}` |
| Stock | `POST /stock/receipts`, `/issues`, `/transfers`, `/adjustments`; `GET /stock/levels`, `/stock/movements` |
| Reports | `GET /reports/stock-summary`, `/low-stock`, `/expiring` |
| Certificates | `GET, POST /certificates`, `GET, PATCH, DELETE /certificates/{id}`, `GET /certificates/{id}/file` |
| Cookbook (internal) | `GET, POST /cookbook`, `GET, PATCH, DELETE /cookbook/{id}` |
| Cookbook (public) | `GET /public/cookbook`, `/public/cookbook/categories`, `/public/cookbook/{slug}` |
| Other | `GET /health` |

List endpoints take `limit` (maximum 200) and `offset`.

## Before real use

* Set `SECRET_KEY` and serve over HTTPS. Login tokens travel in the `Authorization` header.
* There is no login rate limiting. Put the service behind a reverse proxy that limits requests to `/auth/token`.
* Tables are created automatically on start, but there are no schema migrations. Add Alembic before you change the tables on a database that holds real data.
* SQLite works for one server and a small team. For more, set `DATABASE_URL` to PostgreSQL (and `pip install "psycopg[binary]"`). The stock logic is written for both, but the tests run against SQLite only.
* Back up the database file (or Postgres) regularly. The ledger is your audit trail. Back up the `CERTIFICATE_DIR` folder with it, because the database records the certificates but the files live there.
* Uploaded certificates are type-checked but not scanned for malware.
* `/docs` is public by default. If you do not want the API description visible, pass `docs_url=None` and `openapi_url=None` in `app/main.py`.
