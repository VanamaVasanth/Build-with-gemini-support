"""MCP server tests.

They start the real HTTP server (uvicorn, in a thread) and talk to it with the official MCP
client, so headers, middleware and tool code are all exercised together.
"""
import asyncio
import hashlib
import socket
import threading
import time
from datetime import date, timedelta
from types import SimpleNamespace

import httpx
import httpx2
import pytest
import uvicorn
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from sqlalchemy import func, select, text

from app.database import SessionLocal
from app.mcp_server import auth as mcp_auth
from app.mcp_server.server import create_http_app
from app.models import ApiKey, Certificate, Lot, StockLevel, StockMovement
from app.services import api_keys
from tests.conftest import CERT_DIR

KEY_TOOLS = ["list_products", "get_product_stock", "find_available_lots",
             "get_low_stock", "get_expiring_lots", "list_warehouses"]
# Usable without a key. The certificate tools show public certificates only until a key is sent.
PUBLIC_TOOLS = ["whoami", "search_public_cookbook", "get_public_cookbook_entry",
                "list_certificates", "get_certificate", "get_certificate_file"]


# ---------------------------------------------------------------- server and client plumbing
@pytest.fixture(scope="module")
def server_url():
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    server = uvicorn.Server(uvicorn.Config(create_http_app(), host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.time() + 20
    while not server.started and time.time() < deadline:
        time.sleep(0.05)
    assert server.started, "MCP test server did not start"
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=10)


@pytest.fixture
def mcp_call(server_url):
    """call(tool, args, key=..., header="authorization") -> CallToolResult"""

    async def _call(tool, args=None, key=None, header="authorization"):
        headers = {}
        if key:
            headers = {"Authorization": f"Bearer {key}"} if header == "authorization" else {"X-API-Key": key}
        async with httpx2.AsyncClient(headers=headers, timeout=30) as http:
            async with streamable_http_client(f"{server_url}/mcp", http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    return await session.call_tool(tool, args or {})

    return lambda *a, **kw: asyncio.run(_call(*a, **kw))


@pytest.fixture
def list_tools(server_url):
    async def _list():
        async with httpx2.AsyncClient(timeout=30) as http:
            async with streamable_http_client(f"{server_url}/mcp", http_client=http) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    return (await session.list_tools()).tools

    return lambda: asyncio.run(_list())


def payload(result):
    """The structured data of a tool result. Lists come wrapped as {"result": [...]}."""
    data = result.structured_content
    return data["result"] if isinstance(data, dict) and set(data) == {"result"} else data


def message(result) -> str:
    return " ".join(getattr(c, "text", "") for c in result.content)


@pytest.fixture
def new_key():
    def make(name="sales-app", days=None):
        with SessionLocal() as db:
            record, raw = api_keys.create_api_key(db, name=name, expires_in_days=days)
            return record.id, raw

    return make


@pytest.fixture
def key(new_key):
    return new_key()[1]


@pytest.fixture
def stocked_world(make):
    """Two products with stock in two warehouses, one expiring lot, one low-stock product."""
    rice = make.product("RIC-BAS", "Basmati rice", reorder_level="100")  # category "Rice"
    cotton = make.product("CTN-MED", "Cotton lint, medium staple", unit="bales", category="Fibres")
    wh_a, wh_b = make.warehouse("MUM-1", "Mumbai"), make.warehouse("DXB-1", "Dubai")
    soon = make.lot(rice["id"], "B-001", origin="Punjab", supplier="Green Fields Ltd",
                    specs={"broken_pct": 1.5}, expiry_date=str(date.today() + timedelta(days=10)))
    later = make.lot(rice["id"], "B-002", origin="Haryana", expiry_date=str(date.today() + timedelta(days=300)))
    bales = make.lot(cotton["id"], "C-001", origin="Gujarat")
    make.receive(soon["id"], wh_a["id"], "30")
    make.receive(soon["id"], wh_b["id"], "12.5")
    make.receive(later["id"], wh_a["id"], "20")
    make.receive(bales["id"], wh_b["id"], "400")
    return SimpleNamespace(rice=rice, cotton=cotton, wh_a=wh_a, wh_b=wh_b, soon=soon, later=later, bales=bales)


# ---------------------------------------------------------------- the tool set
def test_exactly_the_expected_tools_all_marked_read_only(list_tools):
    tools = list_tools()
    assert sorted(t.name for t in tools) == sorted(KEY_TOOLS + PUBLIC_TOOLS)
    for tool in tools:
        assert tool.annotations is not None and tool.annotations.read_only_hint is True, tool.name
        assert tool.annotations.destructive_hint is False, tool.name
        if tool.name != "get_certificate_file":  # that one returns a document, not JSON
            assert tool.output_schema, f"{tool.name} should describe its output"
    assert all(t.description for t in tools)


def test_tools_cannot_change_any_data(mcp_call, key, stocked_world, client, h, make):
    slug = client.post("/cookbook", headers=h["manager"], json={
        "title": "Open guide", "body": "x", "category": "Guides", "visibility": "public"}).json()["slug"]
    cert_id = make.certificate(visibility="public")["id"]

    def snapshot():
        with SessionLocal() as db:
            return (db.scalar(select(func.count()).select_from(StockMovement)),
                    db.scalar(select(func.sum(StockLevel.quantity))),
                    db.scalar(select(func.count()).select_from(Lot)),
                    db.execute(select(Certificate.id, Certificate.sha256, Certificate.updated_at)).all(),
                    sorted(p.name for p in CERT_DIR.iterdir()))

    before = snapshot()
    calls = [("whoami", {}), ("list_products", {}), ("get_product_stock", {"sku": "RIC-BAS"}),
             ("find_available_lots", {}), ("get_low_stock", {}), ("get_expiring_lots", {"days": 60}),
             ("list_warehouses", {}), ("search_public_cookbook", {}),
             ("get_public_cookbook_entry", {"slug": slug}),
             ("list_certificates", {}), ("get_certificate", {"certificate_id": cert_id}),
             ("get_certificate_file", {"certificate_id": cert_id})]
    assert sorted(t for t, _ in calls) == sorted(KEY_TOOLS + PUBLIC_TOOLS)  # every tool is exercised
    for tool, args in calls:
        assert not mcp_call(tool, args, key=key).is_error, tool
    assert snapshot() == before


# ---------------------------------------------------------------- no key: public tier
def test_anonymous_whoami_reports_public(mcp_call):
    assert payload(mcp_call("whoami")) == {"access": "public", "key_name": None,
                                           "key_prefix": None, "expires_at": None}


@pytest.mark.parametrize("tool,args", [
    ("list_products", {}), ("get_product_stock", {"sku": "RIC-BAS"}), ("find_available_lots", {}),
    ("get_low_stock", {}), ("get_expiring_lots", {}), ("list_warehouses", {}),
])
def test_anonymous_cannot_use_inventory_tools_and_gets_no_data(mcp_call, stocked_world, tool, args):
    result = mcp_call(tool, args)
    assert result.is_error
    assert "API key" in message(result)
    everything = message(result) + str(result.structured_content)
    for secret in ("Basmati", "RIC-BAS", "Cotton", "Green Fields", "Punjab", "MUM-1", "Mumbai", "30.000"):
        assert secret not in everything


def test_anonymous_reads_public_cookbook_only(mcp_call, client, h):
    def entry(title, body, visibility):
        r = client.post("/cookbook", headers=h["manager"], json={
            "title": title, "body": body, "category": "Guides", "visibility": visibility, "tags": ["rice"]})
        assert r.status_code == 201
        return r.json()

    pub = entry("Storing rice", "Keep it dry.", "public")
    prv = entry("Supplier margins", "CONFIDENTIAL-NUMBERS", "private")

    listing = payload(mcp_call("search_public_cookbook"))
    assert [e["slug"] for e in listing] == [pub["slug"]]
    assert set(listing[0]) == {"slug", "title", "summary", "category", "tags", "updated_at"}

    assert payload(mcp_call("get_public_cookbook_entry", {"slug": pub["slug"]}))["body"] == "Keep it dry."

    for result in (mcp_call("get_public_cookbook_entry", {"slug": prv["slug"]}),
                   mcp_call("search_public_cookbook", {"query": "CONFIDENTIAL"}),
                   mcp_call("search_public_cookbook", {"tag": "rice", "category": "Guides"})):
        assert "CONFIDENTIAL-NUMBERS" not in message(result) + str(result.structured_content)
    assert mcp_call("get_public_cookbook_entry", {"slug": prv["slug"]}).is_error
    assert payload(mcp_call("search_public_cookbook", {"query": "CONFIDENTIAL"})) == []


def test_a_key_does_not_unlock_private_cookbook_entries(mcp_call, key, client, h):
    r = client.post("/cookbook", headers=h["manager"], json={
        "title": "Internal only", "body": "SECRET-BODY", "category": "Ops"})
    slug = r.json()["slug"]
    assert mcp_call("get_public_cookbook_entry", {"slug": slug}, key=key).is_error
    assert "SECRET-BODY" not in str(payload(mcp_call("search_public_cookbook", key=key)))


# ---------------------------------------------------------------- with a key: inventory tier
def test_whoami_with_key(mcp_call, new_key):
    key_id, raw = new_key("sales-app", days=30)
    data = payload(mcp_call("whoami", key=raw))
    assert data["access"] == "inventory_read" and data["key_name"] == "sales-app"
    assert data["key_prefix"] == raw[:12] and data["expires_at"] is not None
    assert raw not in str(data)  # the full key is never echoed back


def test_list_products_shows_totals_as_decimal_strings(mcp_call, key, stocked_world):
    rows = {p["sku"]: p for p in payload(mcp_call("list_products", key=key))}
    assert rows["RIC-BAS"]["total_quantity"] == "62.500"
    assert rows["RIC-BAS"]["unit"] == "metric_tons"
    assert rows["RIC-BAS"]["below_reorder_level"] is True      # 62.5 < reorder level 100
    assert rows["CTN-MED"]["total_quantity"] == "400.000" and rows["CTN-MED"]["unit"] == "bales"

    def skus(**args):
        return [p["sku"] for p in payload(mcp_call("list_products", args, key=key))]

    assert skus(query="basmati") == ["RIC-BAS"]
    assert skus(query="ctn") == ["CTN-MED"]                      # matches SKU as well as name
    assert skus(category="rice") == ["RIC-BAS"]                   # case-insensitive
    assert skus(category="Fibres") == ["CTN-MED"]
    assert skus(category="Nothing") == []
    assert sorted(skus()) == ["CTN-MED", "RIC-BAS"]
    assert len(skus(limit=1)) == 1 and skus(limit=1, offset=1) != skus(limit=1)
    assert skus(in_stock_only=True) == skus()                     # both have stock


def test_get_product_stock_lists_lots_with_warehouses(mcp_call, key, stocked_world):
    data = payload(mcp_call("get_product_stock", {"sku": "ric-bas"}, key=key))  # SKU is case-insensitive
    assert data["product"]["total_quantity"] == "62.500"
    lots = {lot["lot_number"]: lot for lot in data["lots"]}
    assert set(lots) == {"B-001", "B-002"}
    first = lots["B-001"]
    assert first["origin"] == "Punjab" and first["supplier"] == "Green Fields Ltd"
    assert first["specs"] == {"broken_pct": 1.5}
    assert first["total_quantity"] == "42.500"
    assert {w["warehouse_code"]: w["quantity"] for w in first["warehouses"]} == {"MUM-1": "30.000", "DXB-1": "12.500"}
    assert data["lots"][0]["lot_number"] == "B-001"  # soonest expiry first


def test_find_available_lots_filters(mcp_call, key, stocked_world):
    def find(**args):
        return [(l["lot_number"], l["total_quantity"]) for l in payload(mcp_call("find_available_lots", args, key=key))]

    assert sorted(find()) == [("B-001", "42.500"), ("B-002", "20.000"), ("C-001", "400.000")]
    assert find(sku="CTN-MED") == [("C-001", "400.000")]
    assert find(category="fibres") == [("C-001", "400.000")]
    assert sorted(find(min_quantity=25)) == [("B-001", "42.500"), ("C-001", "400.000")]
    assert find(sku="RIC-BAS", min_quantity="42.5") == [("B-001", "42.500")]   # at least, so equal counts
    assert find(sku="RIC-BAS", min_quantity="42.501") == []
    # Only stock in Mumbai: B-001 has 30 there, B-002 has 20, cotton has none.
    assert sorted(find(warehouse_code="mum-1")) == [("B-001", "30.000"), ("B-002", "20.000")]
    # With a warehouse given, min_quantity applies to the stock in that warehouse.
    assert find(warehouse_code="MUM-1", min_quantity=25) == [("B-001", "30.000")]
    assert len(find(limit=1)) == 1


def test_stock_that_is_used_up_disappears_from_availability(mcp_call, key, client, h, stocked_world):
    client.post("/stock/issues", headers=h["staff"], json={
        "lot_id": stocked_world.later["id"], "warehouse_id": stocked_world.wh_a["id"], "quantity": "20"})
    lots = [l["lot_number"] for l in payload(mcp_call("find_available_lots", {"sku": "RIC-BAS"}, key=key))]
    assert lots == ["B-001"]


def test_low_stock_and_expiring(mcp_call, key, stocked_world):
    low = payload(mcp_call("get_low_stock", key=key))
    assert [p["sku"] for p in low] == ["RIC-BAS"]
    expiring = payload(mcp_call("get_expiring_lots", {"days": 30}, key=key))
    assert [(e["lot_number"], e["days_left"], e["expired"], e["quantity"]) for e in expiring] == [
        ("B-001", 10, False, "42.500")]
    assert len(payload(mcp_call("get_expiring_lots", {"days": 365}, key=key))) == 2


def test_list_warehouses_only_active(mcp_call, key, client, h, stocked_world):
    client.patch(f"/warehouses/{stocked_world.wh_b['id']}", headers=h["manager"], json={"is_active": False})
    assert [w["code"] for w in payload(mcp_call("list_warehouses", key=key))] == ["MUM-1"]


def test_inactive_products_are_hidden(mcp_call, key, client, h, stocked_world):
    client.patch(f"/products/{stocked_world.cotton['id']}", headers=h["manager"], json={"is_active": False})
    assert [p["sku"] for p in payload(mcp_call("list_products", key=key))] == ["RIC-BAS"]
    assert mcp_call("get_product_stock", {"sku": "CTN-MED"}, key=key).is_error
    assert "C-001" not in str(payload(mcp_call("find_available_lots", key=key)))


def test_errors_are_clean_and_do_not_leak_internals(mcp_call, key, stocked_world):
    result = mcp_call("get_product_stock", {"sku": "NOPE-1"}, key=key)
    assert result.is_error and "NOPE-1" in message(result)
    assert "Traceback" not in message(result) and "sqlalchemy" not in message(result).lower()


@pytest.mark.parametrize("tool,args", [
    ("list_products", {"limit": 0}), ("list_products", {"limit": 5000}), ("list_products", {"offset": -1}),
    ("find_available_lots", {"min_quantity": -3}), ("find_available_lots", {"limit": 0}),
    ("get_expiring_lots", {"days": -1}), ("get_product_stock", {"sku": "X" * 500}),
])
def test_bad_arguments_are_rejected(mcp_call, key, tool, args):
    result = mcp_call(tool, args, key=key)
    assert result.is_error


def test_key_in_x_api_key_header_works_too(mcp_call, key, stocked_world):
    assert payload(mcp_call("whoami", key=key, header="x-api-key"))["access"] == "inventory_read"
    assert len(payload(mcp_call("list_products", key=key, header="x-api-key"))) == 2


# ---------------------------------------------------------------- bad keys fail loudly
def post_mcp(server_url, headers):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
    return httpx.post(f"{server_url}/mcp", json=body, timeout=20,
                      headers={"Accept": "application/json, text/event-stream", **headers})


def test_invalid_key_gets_401_even_for_public_tools(server_url, mcp_call):
    r = post_mcp(server_url, {"Authorization": "Bearer mtk_not-a-real-key"})
    assert r.status_code == 401
    assert r.headers["www-authenticate"].startswith("Bearer")
    assert r.json()["error"] == "invalid_api_key"
    assert post_mcp(server_url, {"X-API-Key": "garbage"}).status_code == 401
    assert post_mcp(server_url, {"Authorization": "Bearer " + "A" * 5000}).status_code == 401
    # Through a real client the failure is an exception, not a silent downgrade to public access.
    with pytest.raises(Exception):
        mcp_call("whoami", key="mtk_not-a-real-key")


def test_revoked_key_stops_working_immediately(server_url, mcp_call, new_key):
    key_id, raw = new_key()
    assert not mcp_call("whoami", key=raw).is_error
    with SessionLocal() as db:
        api_keys.revoke_api_key(db, key_id)
    assert post_mcp(server_url, {"Authorization": f"Bearer {raw}"}).status_code == 401


def test_expired_key_is_rejected(server_url, new_key):
    key_id, raw = new_key(days=1)
    assert post_mcp(server_url, {"Authorization": f"Bearer {raw}"}).status_code == 200
    with SessionLocal() as db:
        db.get(ApiKey, key_id).expires_at = api_keys.utcnow() - timedelta(seconds=1)
        db.commit()
    assert post_mcp(server_url, {"Authorization": f"Bearer {raw}"}).status_code == 401


def test_no_key_and_non_bearer_authorization_are_just_anonymous(server_url, mcp_call):
    assert post_mcp(server_url, {}).status_code == 200
    assert post_mcp(server_url, {"Authorization": "Basic dXNlcjpwYXNz"}).status_code == 200


def test_a_user_login_token_is_not_an_api_key(server_url, h):
    """The REST API's JWT must not work as an MCP key."""
    token = h["admin"]["Authorization"]
    assert post_mcp(server_url, {"Authorization": token}).status_code == 401


# ---------------------------------------------------------------- identity never leaks between requests
def test_identity_is_decided_per_request(mcp_call, new_key):
    _, key_a = new_key("app-a")
    _, key_b = new_key("app-b")
    sequence = [key_a, None, key_b, key_a, None, key_b, None, key_a]
    seen = [payload(mcp_call("whoami", key=k))["key_name"] for k in sequence]
    assert seen == ["app-a", None, "app-b", "app-a", None, "app-b", None, "app-a"]


# ---------------------------------------------------------------- keys at rest
def test_only_a_hash_of_the_key_is_stored(new_key):
    key_id, raw = new_key("secret-holder")
    assert raw.startswith("mtk_") and len(raw) > 40
    with SessionLocal() as db:
        record = db.get(ApiKey, key_id)
        assert record.key_hash == hashlib.sha256(raw.encode()).hexdigest()
        assert record.key_prefix == raw[:12]
        dump = db.execute(text("SELECT * FROM api_keys")).all()
    assert raw not in str(dump)


def test_keys_are_unique_and_service_rules():
    with SessionLocal() as db:
        keys = {api_keys.create_api_key(db, name="k")[1] for _ in range(20)}
        assert len(keys) == 20
        assert api_keys.verify_api_key(db, "") is None
        assert api_keys.verify_api_key(db, "x" * 201) is None
        assert api_keys.verify_api_key(db, "mtk_unknown") is None
        record, raw = api_keys.create_api_key(db, name="  padded name  ", expires_in_days=7)
        assert record.name == "padded name"
        assert 6.9 < (record.expires_at - api_keys.utcnow()).total_seconds() / 86400 < 7.1
        assert api_keys.key_status(record) == "active"
        api_keys.revoke_api_key(db, record.id)
        assert api_keys.key_status(record) == "revoked" and api_keys.verify_api_key(db, raw) is None
        with pytest.raises(Exception):
            api_keys.create_api_key(db, name="  ")
        with pytest.raises(Exception):
            api_keys.create_api_key(db, name="x", expires_in_days=0)
        with pytest.raises(Exception):
            api_keys.revoke_api_key(db, 99999)


# ---------------------------------------------------------------- header parsing and stdio
@pytest.mark.parametrize("headers,expected", [
    ({"authorization": "Bearer abc"}, "abc"),
    ({"authorization": "bearer abc"}, "abc"),
    ({"authorization": "BEARER   abc  "}, "abc"),
    ({"x-api-key": "xyz"}, "xyz"),
    ({"authorization": "Bearer abc", "x-api-key": "xyz"}, "abc"),
    ({"authorization": "Basic abc"}, None),
    ({"authorization": "Bearer "}, None),
    ({"x-api-key": "   "}, None),
    ({}, None),
])
def test_extract_key(headers, expected):
    from starlette.datastructures import Headers
    assert mcp_auth.extract_key(Headers(headers)) == expected


def test_stdio_uses_the_process_key_and_http_ignores_it(new_key):
    key_id, raw = new_key("stdio-app")
    principal = mcp_auth.principal_for_key(raw)
    assert principal is not None and principal.name == "stdio-app"
    mcp_auth.set_stdio_principal(principal)
    try:
        stdio_ctx = SimpleNamespace(request_context=SimpleNamespace(request=None))
        assert mcp_auth.current_principal(stdio_ctx).name == "stdio-app"
        # An HTTP request that was never authenticated must not inherit the stdio key.
        http_ctx = SimpleNamespace(request_context=SimpleNamespace(
            request=SimpleNamespace(scope={mcp_auth.SCOPE_KEY: None})))
        assert mcp_auth.current_principal(http_ctx) is None
        no_marker = SimpleNamespace(request_context=SimpleNamespace(request=SimpleNamespace(scope={})))
        assert mcp_auth.current_principal(no_marker) is None  # fails closed
    finally:
        mcp_auth.set_stdio_principal(None)


# ---------------------------------------------------------------- network protections
def test_health_needs_no_key(server_url):
    assert httpx.get(f"{server_url}/health", timeout=10).json() == {"status": "ok"}


def test_requests_for_other_host_names_are_refused(server_url):
    """Guards against DNS rebinding: a web page cannot reach this server through a hostile domain name."""
    r = post_mcp(server_url, {"Host": "evil.example"})
    assert r.status_code in (400, 403, 421)


def test_requests_from_web_pages_are_refused(server_url):
    r = post_mcp(server_url, {"Origin": "https://evil.example"})
    assert r.status_code in (400, 403)
