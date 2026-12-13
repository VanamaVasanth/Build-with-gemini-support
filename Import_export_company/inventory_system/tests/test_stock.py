import threading
from decimal import Decimal

from sqlalchemy.orm import sessionmaker

from app.database import Base, make_engine
from app.enums import Role
from app.errors import InsufficientStock
from app.models import Lot, Product, User, Warehouse
from app.services import stock as stock_service


def level(client, h, lot_id, warehouse_id=None):
    params = {"lot_id": lot_id, "include_zero": True}
    if warehouse_id:
        params["warehouse_id"] = warehouse_id
    rows = client.get("/stock/levels", headers=h["staff"], params=params).json()
    return Decimal(rows[0]["quantity"]) if rows else Decimal("0")


def post(client, h, path, who="staff", **body):
    return client.post(f"/stock/{path}", headers=h[who], json=body)


# ---------------------------------------------------------------- basic flow
def test_receive_then_issue_updates_level_and_ledger(client, h, make):
    product, wh, lot = make.stocked("10")
    assert level(client, h, lot["id"]) == Decimal("10")

    r = post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="4.5",
             reference="SHIP-1")
    assert r.status_code == 201
    assert r.json()["quantity"] == "-4.500"  # signed, 3 decimals
    assert level(client, h, lot["id"]) == Decimal("5.500")

    ledger = client.get("/stock/movements", headers=h["staff"], params={"lot_id": lot["id"]}).json()
    assert [(m["movement_type"], m["quantity"]) for m in ledger] == [
        ("issue", "-4.500"), ("receipt", "10.000")]
    assert ledger[0]["reference"] == "SHIP-1"
    assert ledger[0]["created_by"] is not None


def test_cannot_issue_more_than_is_in_stock(client, h, make):
    _, wh, lot = make.stocked("10")
    r = post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="10.001")
    assert r.status_code == 409
    assert "10.000 available" in r.json()["detail"]
    assert level(client, h, lot["id"]) == Decimal("10")
    # A failed issue leaves no ledger row behind.
    ledger = client.get("/stock/movements", headers=h["staff"], params={"lot_id": lot["id"]}).json()
    assert len(ledger) == 1


def test_can_issue_exactly_everything(client, h, make):
    _, wh, lot = make.stocked("10")
    assert post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="10").status_code == 201
    assert level(client, h, lot["id"]) == Decimal("0")
    assert post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="0.001").status_code == 409


def test_issue_from_warehouse_that_never_held_the_lot(client, h, make):
    _, _, lot = make.stocked("10")
    other = make.warehouse("WH-B", "Warehouse B")
    r = post(client, h, "issues", lot_id=lot["id"], warehouse_id=other["id"], quantity="1")
    assert r.status_code == 409


# ---------------------------------------------------------------- precision
def test_decimal_arithmetic_is_exact(client, h, make):
    """0.3 - 0.1 - 0.2 is not 0 in floating point. Here it must be exactly 0."""
    product, wh = make.product(), make.warehouse()
    lot = make.lot(product["id"])
    make.receive(lot["id"], wh["id"], "0.3")
    assert post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="0.1").status_code == 201
    assert post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="0.2").status_code == 201
    assert level(client, h, lot["id"]) == Decimal("0.000")


def test_more_than_three_decimals_rejected(client, h, make):
    _, wh, lot = make.stocked("1")
    r = post(client, h, "receipts", lot_id=lot["id"], warehouse_id=wh["id"], quantity="1.0001")
    assert r.status_code == 422


def test_zero_negative_and_unknown_fields_rejected(client, h, make):
    _, wh, lot = make.stocked("1")
    base = {"lot_id": lot["id"], "warehouse_id": wh["id"]}
    assert post(client, h, "receipts", **base, quantity="0").status_code == 422
    assert post(client, h, "receipts", **base, quantity="-5").status_code == 422
    assert post(client, h, "issues", **base, quantity="-5").status_code == 422
    assert post(client, h, "receipts", **base, quantity="1", created_by=99).status_code == 422


# ---------------------------------------------------------------- transfers
def test_transfer_moves_stock_and_links_both_ledger_rows(client, h, make):
    _, wh_a, lot = make.stocked("10")
    wh_b = make.warehouse("WH-B", "Warehouse B")
    r = post(client, h, "transfers", lot_id=lot["id"], from_warehouse_id=wh_a["id"],
             to_warehouse_id=wh_b["id"], quantity="3")
    assert r.status_code == 201
    out, into = r.json()
    assert out["movement_type"] == "transfer_out" and out["quantity"] == "-3.000"
    assert into["movement_type"] == "transfer_in" and into["quantity"] == "3.000"
    assert out["transfer_id"] == into["transfer_id"] is not None
    assert level(client, h, lot["id"], wh_a["id"]) == Decimal("7")
    assert level(client, h, lot["id"], wh_b["id"]) == Decimal("3")


def test_failed_transfer_changes_nothing(client, h, make):
    _, wh_a, lot = make.stocked("10")
    wh_b = make.warehouse("WH-B", "Warehouse B")
    r = post(client, h, "transfers", lot_id=lot["id"], from_warehouse_id=wh_a["id"],
             to_warehouse_id=wh_b["id"], quantity="10.5")
    assert r.status_code == 409
    assert level(client, h, lot["id"], wh_a["id"]) == Decimal("10")
    assert level(client, h, lot["id"], wh_b["id"]) == Decimal("0")
    assert len(client.get("/stock/movements", headers=h["staff"]).json()) == 1


def test_transfer_to_same_warehouse_rejected(client, h, make):
    _, wh, lot = make.stocked("10")
    r = post(client, h, "transfers", lot_id=lot["id"], from_warehouse_id=wh["id"],
             to_warehouse_id=wh["id"], quantity="1")
    assert r.status_code == 422


# ---------------------------------------------------------------- adjustments and roles
def test_staff_cannot_adjust_but_manager_can(client, h, make):
    _, wh, lot = make.stocked("10")
    body = dict(lot_id=lot["id"], warehouse_id=wh["id"], quantity="-2", reason="Count found 2 t short")
    assert post(client, h, "adjustments", "staff", **body).status_code == 403
    r = post(client, h, "adjustments", "manager", **body)
    assert r.status_code == 201
    assert r.json()["movement_type"] == "adjustment"
    assert "Count found 2 t short" in r.json()["note"]
    assert level(client, h, lot["id"]) == Decimal("8")


def test_adjustment_needs_reason_and_cannot_go_negative(client, h, make):
    _, wh, lot = make.stocked("10")
    base = dict(lot_id=lot["id"], warehouse_id=wh["id"])
    assert post(client, h, "adjustments", "manager", **base, quantity="1").status_code == 422
    assert post(client, h, "adjustments", "manager", **base, quantity="0", reason="none").status_code == 422
    assert post(client, h, "adjustments", "manager", **base, quantity="-11",
                reason="Too much").status_code == 409


def test_every_stock_endpoint_requires_login(client, make):
    for method, path in [("get", "/stock/levels"), ("get", "/stock/movements"),
                         ("post", "/stock/receipts"), ("post", "/stock/issues"),
                         ("post", "/stock/transfers"), ("post", "/stock/adjustments"),
                         ("get", "/reports/stock-summary")]:
        assert getattr(client, method)(path).status_code == 401, path


# ---------------------------------------------------------------- inactive records
def test_cannot_receive_into_inactive_warehouse_but_can_drain_it(client, h, make):
    _, wh, lot = make.stocked("10")
    client.patch(f"/warehouses/{wh['id']}", headers=h["manager"], json={"is_active": False})
    assert post(client, h, "receipts", lot_id=lot["id"], warehouse_id=wh["id"], quantity="1").status_code == 409
    assert post(client, h, "issues", lot_id=lot["id"], warehouse_id=wh["id"], quantity="10").status_code == 201


def test_cannot_receive_inactive_product_or_create_lot_for_it(client, h, make):
    product, wh, lot = make.stocked("10")
    client.patch(f"/products/{product['id']}", headers=h["manager"], json={"is_active": False})
    assert post(client, h, "receipts", lot_id=lot["id"], warehouse_id=wh["id"], quantity="1").status_code == 409
    r = client.post("/lots", headers=h["staff"], json={"product_id": product["id"], "lot_number": "NEW"})
    assert r.status_code == 409


# ---------------------------------------------------------------- catalogue rules
def test_duplicate_sku_and_lot_number_conflict(client, h, make):
    product = make.product()
    dup = client.post("/products", headers=h["manager"],
                      json={"sku": "ric-bas", "name": "x", "category": "c", "unit": "kg"})
    assert dup.status_code == 409  # SKUs are upper-cased, so this is the same SKU
    make.lot(product["id"], "L-1")
    again = client.post("/lots", headers=h["staff"], json={"product_id": product["id"], "lot_number": "L-1"})
    assert again.status_code == 409
    other = make.product("RIC-WHT", "White rice")
    assert make.lot(other["id"], "L-1")["lot_number"] == "L-1"  # same number, different product is fine


def test_unit_cannot_change_once_lots_exist(client, h, make):
    product = make.product()
    assert client.patch(f"/products/{product['id']}", headers=h["manager"], json={"unit": "kg"}).status_code == 200
    make.lot(product["id"])
    assert client.patch(f"/products/{product['id']}", headers=h["manager"], json={"unit": "bales"}).status_code == 409


def test_patch_rejects_null_and_unknown_fields(client, h, make):
    product = make.product()
    url = f"/products/{product['id']}"
    assert client.patch(url, headers=h["manager"], json={"name": None}).status_code == 422
    assert client.patch(url, headers=h["manager"], json={"sku": "NEW-SKU"}).status_code == 422


def test_lot_detail_shows_stock_per_warehouse(client, h, make):
    _, wh_a, lot = make.stocked("10")
    wh_b = make.warehouse("WH-B", "Warehouse B")
    post(client, h, "transfers", lot_id=lot["id"], from_warehouse_id=wh_a["id"],
         to_warehouse_id=wh_b["id"], quantity="4")
    detail = client.get(f"/lots/{lot['id']}", headers=h["staff"]).json()
    assert detail["total_quantity"] == "10.000"
    assert {s["warehouse_code"]: s["quantity"] for s in detail["stock"]} == {"WH-A": "6.000", "WH-B": "4.000"}


def test_lot_specs_and_expiry_can_be_edited_and_cleared(client, h, make):
    product = make.product()
    lot = make.lot(product["id"], specs={"moisture_pct": 13.5, "grade": "A"}, expiry_date="2030-01-31")
    assert lot["specs"] == {"moisture_pct": 13.5, "grade": "A"}
    r = client.patch(f"/lots/{lot['id']}", headers=h["staff"], json={"expiry_date": None, "origin": "Punjab"})
    assert r.status_code == 200
    assert r.json()["expiry_date"] is None and r.json()["origin"] == "Punjab"


# ---------------------------------------------------------------- reports
def test_low_stock_and_summary(client, h, make):
    product = make.product(reorder_level="20")
    wh = make.warehouse()
    lot = make.lot(product["id"])
    make.receive(lot["id"], wh["id"], "15")
    quiet = make.product("RIC-WHT", "White rice")  # no reorder level, no stock: never "low"

    low = client.get("/reports/low-stock", headers=h["staff"]).json()
    assert [p["sku"] for p in low] == ["RIC-BAS"]
    assert low[0]["total_quantity"] == "15.000" and low[0]["reorder_level"] == "20.000"

    make.receive(lot["id"], wh["id"], "5")
    assert client.get("/reports/low-stock", headers=h["staff"]).json() == []

    summary = {p["sku"]: p for p in client.get("/reports/stock-summary", headers=h["staff"]).json()}
    assert summary["RIC-BAS"]["total_quantity"] == "20.000"
    assert summary[quiet["sku"]]["total_quantity"] == "0.000"


def test_expiring_report_only_lists_lots_that_still_have_stock(client, h, make):
    from datetime import date, timedelta
    product, wh = make.product(), make.warehouse()
    soon = make.lot(product["id"], "SOON", expiry_date=str(date.today() + timedelta(days=10)))
    past = make.lot(product["id"], "PAST", expiry_date=str(date.today() - timedelta(days=3)))
    far = make.lot(product["id"], "FAR", expiry_date=str(date.today() + timedelta(days=400)))
    empty = make.lot(product["id"], "EMPTY", expiry_date=str(date.today() + timedelta(days=1)))
    for lot in (soon, past, far):
        make.receive(lot["id"], wh["id"], "5")
    rows = client.get("/reports/expiring", headers=h["staff"], params={"days": 30}).json()
    assert [(r["lot_number"], r["expired"], r["days_left"]) for r in rows] == [
        ("PAST", True, -3), ("SOON", False, 10)]
    assert empty["lot_number"] not in [r["lot_number"] for r in rows]


# ---------------------------------------------------------------- concurrency
def test_concurrent_issues_never_oversell(tmp_path, request):
    """25 simultaneous 1-ton issues against 10 tons of stock: exactly 10 may succeed."""
    engine = make_engine(f"sqlite:///{tmp_path / 'race.db'}")
    request.addfinalizer(engine.dispose)  # runs even if an assertion below fails
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    with Session() as db:
        user = User(username="u", hashed_password="x", role=Role.staff)
        product = Product(sku="P", name="P", category="c", unit="kg")
        warehouse = Warehouse(code="W", name="W")
        db.add_all([user, product, warehouse])
        db.flush()
        lot = Lot(product_id=product.id, lot_number="L")
        db.add(lot)
        db.commit()
        stock_service.receive(db, user, lot_id=lot.id, warehouse_id=warehouse.id, quantity=Decimal("10"))
        ids = (user.id, lot.id, warehouse.id)

    results, errors = [], []
    barrier = threading.Barrier(25)

    def worker():
        try:
            # Wait *before* opening a connection: the pool holds 15, and 25 threads that each
            # hold one while waiting here would block each other forever.
            barrier.wait(timeout=30)  # release all threads together to maximise contention
            with Session() as db:
                user = db.get(User, ids[0])
                try:
                    stock_service.issue(db, user, lot_id=ids[1], warehouse_id=ids[2], quantity=Decimal("1"))
                    results.append("ok")
                except InsufficientStock:
                    results.append("short")
        except Exception as exc:  # anything else is a real failure; never let a thread die silently
            errors.append(repr(exc))

    threads = [threading.Thread(target=worker) for _ in range(25)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)

    assert not any(t.is_alive() for t in threads), "worker threads are still running"
    assert not errors, sorted(set(errors))
    assert results.count("ok") == 10
    assert results.count("short") == 15
    with Session() as db:
        from sqlalchemy import select

        from app.models import StockLevel
        assert db.scalar(select(StockLevel.quantity)) == Decimal("0")
