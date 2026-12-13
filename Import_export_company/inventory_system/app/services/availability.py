"""What stock is available to sell. Read-only, used by the MCP server."""
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.errors import NotFound
from app.models import Lot, Product, StockLevel, Warehouse
from app.schemas import LotAvailability, ProductStockDetail, WarehouseInfo, WarehouseStock
from app.services import reports


def find_available_lots(
    db: Session,
    *,
    sku: str | None = None,
    category: str | None = None,
    min_quantity: Decimal | None = None,
    warehouse_code: str | None = None,
    limit: int = 50,
) -> list[LotAvailability]:
    """Lots of active products that hold stock, with their warehouses.

    Soonest-expiring lots come first within each product. `min_quantity` applies to the
    lot's total (or to its stock in `warehouse_code` when that is given).
    """
    stmt = (
        select(StockLevel, Lot, Product, Warehouse)
        .join(Lot, StockLevel.lot_id == Lot.id)
        .join(Product, Lot.product_id == Product.id)
        .join(Warehouse, StockLevel.warehouse_id == Warehouse.id)
        .where(StockLevel.quantity > 0, Product.is_active.is_(True))
        .order_by(Product.name, Lot.expiry_date.is_(None), Lot.expiry_date, Lot.lot_number, Warehouse.code)
    )
    if sku:
        stmt = stmt.where(Product.sku == sku.strip().upper())
    if category:
        stmt = stmt.where(func.lower(Product.category) == category.strip().lower())
    if warehouse_code:
        stmt = stmt.where(Warehouse.code == warehouse_code.strip().upper())

    by_lot: dict[int, LotAvailability] = {}
    for level, lot, product, warehouse in db.execute(stmt).all():
        entry = by_lot.get(lot.id)
        if entry is None:
            entry = by_lot[lot.id] = LotAvailability(
                sku=product.sku, product_name=product.name, category=product.category,
                unit=product.unit, lot_number=lot.lot_number, origin=lot.origin,
                supplier=lot.supplier, expiry_date=lot.expiry_date, specs=lot.specs or {},
                total_quantity=Decimal("0"), warehouses=[],
            )
        entry.warehouses.append(WarehouseStock(
            warehouse_code=warehouse.code, warehouse_name=warehouse.name, quantity=level.quantity))
        entry.total_quantity += level.quantity

    lots = list(by_lot.values())
    if min_quantity is not None:
        lots = [lot for lot in lots if lot.total_quantity >= min_quantity]
    return lots[:limit]


def product_stock_detail(db: Session, sku: str) -> ProductStockDetail:
    summaries = reports.product_stock(db, sku=sku)
    if not summaries:
        raise NotFound(f"No active product with SKU '{sku.strip().upper()}'")
    return ProductStockDetail(
        product=summaries[0],
        lots=find_available_lots(db, sku=sku, limit=200),
    )


def active_warehouses(db: Session) -> list[WarehouseInfo]:
    rows = db.scalars(select(Warehouse).where(Warehouse.is_active.is_(True)).order_by(Warehouse.code))
    return [WarehouseInfo.model_validate(w) for w in rows]
