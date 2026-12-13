"""The MCP server: twelve read-only tools.

* Public (no key): whoami, search_public_cookbook, get_public_cookbook_entry
* Certificates (public ones need no key, private ones need an API key):
  list_certificates, get_certificate, get_certificate_file
* Inventory (API key needed): list_products, get_product_stock, find_available_lots,
  get_low_stock, get_expiring_lots, list_warehouses

Nothing here can change stock, products, users, certificates or cookbook entries.
Private cookbook entries are never exposed through MCP.
"""
import logging
from decimal import Decimal
from typing import Annotated

import anyio
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import BlobResourceContents, CallToolResult, EmbeddedResource, TextContent, ToolAnnotations
from pydantic import Field
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse

from app.config import get_settings
from app.database import SessionLocal
from app.enums import CertificateType
from app.errors import InventoryError
from app.mcp_server.auth import ApiKeyMiddleware, Principal, current_principal
from app.schemas import (
    CertificateInfo,
    CookbookPublicListItem,
    CookbookPublicOut,
    ExpiringLot,
    LotAvailability,
    ProductStockDetail,
    ProductStockSummary,
    WarehouseInfo,
    WhoAmI,
)
from app.services import availability, reports
from app.services import certificates as certificate_service
from app.services import cookbook as cookbook_service

log = logging.getLogger("inventory.mcp")

INSTRUCTIONS = """\
Read-only access to the Meridian Trade Co. inventory of cotton, wool, jute, rice, grains, pulses and oilseeds.

Access levels:
- Without an API key you can read public cookbook entries and public certificates.
- With an API key (sent as 'Authorization: Bearer <key>' or 'X-API-Key: <key>', or MCP_API_KEY over stdio)
  you can also check inventory (products, stock, lots, low stock, expiring lots) and read private certificates.
Call whoami first to see which level you have.

Notes for using the data:
- Every quantity is a decimal string in the product's own unit (metric_tons, kg or bales).
- A SKU identifies a product, for example RIC-BAS. Use list_products to find SKUs.
- 'Available' means stock held in a warehouse. It is not reduced by orders that are not yet recorded as shipped.
- Lots carry origin, supplier, expiry date and quality specs, useful for matching goods to a buyer.
- Certificates (quality, food safety, organic, halal, origin, phytosanitary, inspection, licences) can cover the whole company, one product or one lot. Check a certificate's status before relying on it. list_certificates hides expired ones unless you ask. get_certificate_file returns the document itself, with a SHA-256 you can verify.
- Products below their reorder level (get_low_stock) are ones to source. Lots close to expiry (get_expiring_lots) are ones to sell soon.
"""

NEEDS_KEY = (
    "This tool needs an API key. Send it as 'Authorization: Bearer <key>' (or the 'X-API-Key' header; "
    "over stdio, set MCP_API_KEY). Public cookbook tools work without a key."
)

READ_ONLY = ToolAnnotations(
    read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False
)

Limit = Annotated[int, Field(ge=1, le=200, description="Maximum number of results")]

mcp = MCPServer("meridian-inventory", title="Meridian Trade Co. inventory", instructions=INSTRUCTIONS)


def _caller(ctx: Context, tool: str, *, need_key: bool = False) -> Principal | None:
    principal = current_principal(ctx)
    log.info("tool=%s caller=%s", tool, principal.key_prefix if principal else "anonymous")
    if need_key and principal is None:
        raise ToolError(NEEDS_KEY)
    return principal


async def _db(fn, /, *args, **kwargs):
    """Run a blocking database function in a worker thread, with its own session."""

    def run():
        with SessionLocal() as db:
            return fn(db, *args, **kwargs)

    try:
        return await anyio.to_thread.run_sync(run)
    except InventoryError as exc:  # expected problems, such as an unknown SKU
        raise ToolError(exc.detail) from exc


# ------------------------------------------------------------------ no key needed
@mcp.tool(annotations=READ_ONLY)
async def whoami(ctx: Context) -> WhoAmI:
    """Shows whether this connection has an API key and which one. Call it first to check your key works."""
    principal = _caller(ctx, "whoami")
    if principal is None:
        return WhoAmI(access="public")
    return WhoAmI(access="inventory_read", key_name=principal.name,
                  key_prefix=principal.key_prefix, expires_at=principal.expires_at)


@mcp.tool(annotations=READ_ONLY)
async def search_public_cookbook(
    ctx: Context,
    query: Annotated[str | None, Field(max_length=100, description="Words to look for")] = None,
    category: Annotated[str | None, Field(max_length=60)] = None,
    tag: Annotated[str | None, Field(max_length=40)] = None,
    limit: Annotated[int, Field(ge=1, le=100)] = 20,
    offset: Annotated[int, Field(ge=0)] = 0,
) -> list[CookbookPublicListItem]:
    """Searches the public cookbook: guides and procedures the company has chosen to publish. Needs no key."""
    _caller(ctx, "search_public_cookbook")

    def work(db):
        entries = cookbook_service.list_public(db, q=query, category=category, tag=tag,
                                               limit=limit, offset=offset)
        return [CookbookPublicListItem.model_validate(e) for e in entries]

    return await _db(work)


@mcp.tool(annotations=READ_ONLY)
async def get_public_cookbook_entry(
    ctx: Context, slug: Annotated[str, Field(max_length=100, description="The entry's slug")]
) -> CookbookPublicOut:
    """Reads one public cookbook entry in full (Markdown body). Needs no key."""
    _caller(ctx, "get_public_cookbook_entry")
    return await _db(lambda db: CookbookPublicOut.model_validate(cookbook_service.get_public(db, slug)))


# ------------------------------------------------------------------ certificates (public ones need no key)
@mcp.tool(annotations=READ_ONLY)
async def list_certificates(
    ctx: Context,
    sku: Annotated[str | None, Field(max_length=40, description="Certificates that apply to this product: company-wide ones, its own, and its lots'")] = None,
    lot_number: Annotated[str | None, Field(max_length=60, description="With sku: narrow lot certificates to this lot")] = None,
    certificate_type: Annotated[CertificateType | None, Field(description="For example organic, halal, phytosanitary")] = None,
    include_expired: Annotated[bool, Field(description="Also list certificates past their expiry date")] = False,
    limit: Limit = 50,
) -> list[CertificateInfo]:
    """Lists the company's certificates with their issuer, validity dates and scope (company, product or lot).
    Without an API key you see public certificates only. With a key you also see private ones.
    Expired certificates are left out unless include_expired is true. Withdrawn ones are never listed."""
    principal = _caller(ctx, "list_certificates")
    statuses = ("valid", "expired") if include_expired else ("valid",)

    def work(db):
        found = certificate_service.list_certificates(
            db, include_private=principal is not None, statuses=statuses, certificate_type=certificate_type,
            sku=sku, lot_number=lot_number, limit=limit)
        return [certificate_service.to_info(c) for c in found]

    return await _db(work)


@mcp.tool(annotations=READ_ONLY)
async def get_certificate(
    ctx: Context, certificate_id: Annotated[int, Field(ge=1, description="The id from list_certificates")]
) -> CertificateInfo:
    """Details of one certificate. A private certificate is reported as not found unless you have an API key."""
    principal = _caller(ctx, "get_certificate")
    return await _db(lambda db: certificate_service.to_info(certificate_service.get_certificate(
        db, certificate_id, include_private=principal is not None, statuses=("valid", "expired"))))


@mcp.tool(annotations=READ_ONLY)
async def get_certificate_file(
    ctx: Context, certificate_id: Annotated[int, Field(ge=1, description="The id from list_certificates")]
) -> CallToolResult:
    """Returns the certificate document itself (PDF, PNG or JPEG) as an embedded resource, base64-encoded.
    The file's SHA-256 is in the details so you can verify it. The file is checked before it is sent.
    A private certificate is reported as not found unless you have an API key."""
    principal = _caller(ctx, "get_certificate_file")

    def work(db):
        certificate = certificate_service.get_certificate(
            db, certificate_id, include_private=principal is not None, statuses=("valid", "expired"))
        info = certificate_service.to_info(certificate)
        return info, certificate.content_type, certificate_service.read_base64(certificate)

    info, content_type, blob = await _db(work)
    return CallToolResult(
        content=[
            TextContent(type="text", text=(
                f"{info.title} ({info.status}). {info.file.filename}, {info.file.size_bytes} bytes, "
                f"SHA-256 {info.file.sha256}. The document is attached below.")),
            EmbeddedResource(type="resource", resource=BlobResourceContents(
                uri=f"certificate://{info.id}", mime_type=content_type, blob=blob)),
        ],
        structured_content=info.model_dump(mode="json"),
    )

# ------------------------------------------------------------------ API key needed
@mcp.tool(annotations=READ_ONLY)
async def list_products(
    ctx: Context,
    category: Annotated[str | None, Field(max_length=60, description="For example 'Rice'")] = None,
    query: Annotated[str | None, Field(max_length=100, description="Part of a name or SKU")] = None,
    in_stock_only: bool = False,
    limit: Limit = 50,
    offset: Annotated[int, Field(ge=0)] = 0,
) -> list[ProductStockSummary]:
    """Lists active products with total stock across all lots and warehouses. Needs an API key."""
    _caller(ctx, "list_products", need_key=True)
    return await _db(reports.product_stock, category=category, q=query,
                     in_stock_only=in_stock_only, limit=limit, offset=offset)


@mcp.tool(annotations=READ_ONLY)
async def get_product_stock(
    ctx: Context, sku: Annotated[str, Field(max_length=40, description="For example RIC-BAS")]
) -> ProductStockDetail:
    """Stock for one product: the total, plus every lot that holds stock with its origin, supplier,
    expiry, quality specs and warehouses. Needs an API key."""
    _caller(ctx, "get_product_stock", need_key=True)
    return await _db(availability.product_stock_detail, sku)


@mcp.tool(annotations=READ_ONLY)
async def find_available_lots(
    ctx: Context,
    sku: Annotated[str | None, Field(max_length=40)] = None,
    category: Annotated[str | None, Field(max_length=60)] = None,
    min_quantity: Annotated[
        Decimal | None,
        Field(gt=0, max_digits=15, decimal_places=3,
              description="Only lots holding at least this much, in the product's unit"),
    ] = None,
    warehouse_code: Annotated[str | None, Field(max_length=20, description="Only stock in this warehouse")] = None,
    limit: Limit = 50,
) -> list[LotAvailability]:
    """Finds lots that have stock, filtered by product, category, minimum quantity or warehouse.
    Use it to see what can be offered to a buyer. Needs an API key."""
    _caller(ctx, "find_available_lots", need_key=True)
    return await _db(availability.find_available_lots, sku=sku, category=category,
                     min_quantity=min_quantity, warehouse_code=warehouse_code, limit=limit)


@mcp.tool(annotations=READ_ONLY)
async def get_low_stock(ctx: Context) -> list[ProductStockSummary]:
    """Products whose total stock is below their reorder level. These are the ones to source from sellers.
    Needs an API key."""
    _caller(ctx, "get_low_stock", need_key=True)
    return await _db(reports.product_stock, below_reorder_only=True)


@mcp.tool(annotations=READ_ONLY)
async def get_expiring_lots(
    ctx: Context,
    days: Annotated[int, Field(ge=0, le=3650, description="Look this many days ahead")] = 30,
) -> list[ExpiringLot]:
    """Lots that still hold stock and expire within the given days, or have already expired.
    These are the ones to sell soon. Needs an API key."""
    _caller(ctx, "get_expiring_lots", need_key=True)
    return await _db(reports.expiring_lots, days)


@mcp.tool(annotations=READ_ONLY)
async def list_warehouses(ctx: Context) -> list[WarehouseInfo]:
    """Active warehouses, with the codes used by find_available_lots. Needs an API key."""
    _caller(ctx, "list_warehouses", need_key=True)
    return await _db(availability.active_warehouses)


# ------------------------------------------------------------------ HTTP app
@mcp.custom_route("/health", methods=["GET"], include_in_schema=False)
async def health(_: Request) -> JSONResponse:
    return JSONResponse({"status": "ok"})


def create_http_app() -> Starlette:
    """The streamable-HTTP app at /mcp.

    Stateless: every request stands alone and carries its own key, so one caller can never
    inherit another caller's identity through a shared session.
    """
    hosts = ["127.0.0.1:*", "localhost:*", "[::1]:*"]
    for host in get_settings().mcp_allowed_host_list:
        hosts += [host, f"{host}:*"]
    security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=hosts,
        allowed_origins=[],  # requests from web pages are refused; server-side apps send no Origin
    )
    app = mcp.streamable_http_app(
        streamable_http_path="/mcp",
        json_response=True,
        stateless_http=True,
        transport_security=security,
    )
    app.add_middleware(ApiKeyMiddleware)
    return app
