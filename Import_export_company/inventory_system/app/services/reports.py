"""Read-only stock queries shared by the REST API and the MCP server.

Keeping them in one place means both interfaces use the same definition of
"below reorder level", "in stock" and "expiring".
"""
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import Lot, Product, StockLevel
from app.schemas import ExpiringLot, ProductStockSummary
from app.utils import like_pattern


def product_stock(
    db: Session,
    *,
    sku: str | None = None,
    category: str | None = None,
    q: str | None = None,
    in_stock_only: bool = False,
    below_reorder_only: bool = False,
    limit: int | None = None,
    offset: int = 0,
) -> list[ProductStockSummary]:
    """Active products with their total stock across all lots and warehouses."""
    total = func.coalesce(func.sum(StockLevel.quantity), 0)
    stmt = (
        select(Product, total)
        .outerjoin(Lot, Lot.product_id == Product.id)
        .outerjoin(StockLevel, StockLevel.lot_id == Lot.id)
        .where(Product.is_active.is_(True))
        .group_by(Product.id)
        .order_by(Product.category, Product.name)
    )
    if sku:
        stmt = stmt.where(Product.sku == sku.strip().upper())
    if category:
        stmt = stmt.where(func.lower(Product.category) == category.strip().lower())
    if q:
        pattern = like_pattern(q)
        stmt = stmt.where(Product.name.ilike(pattern, escape="\\") | Product.sku.ilike(pattern, escape="\\"))
    if in_stock_only:
        stmt = stmt.having(total > 0)
    if limit is not None and not below_reorder_only:
        stmt = stmt.limit(limit).offset(offset)

    summaries = [
        ProductStockSummary(
            product_id=p.id, sku=p.sku, name=p.name, category=p.category, unit=p.unit,
            total_quantity=qty, reorder_level=p.reorder_level,
            below_reorder_level=p.reorder_level > 0 and qty < p.reorder_level,
        )
        for p, qty in db.execute(stmt).all()
    ]
    if below_reorder_only:
        # "Below reorder level" is computed from the totals, so it is filtered after the query.
        summaries = [s for s in summaries if s.below_reorder_level]
        if limit is not None:
            summaries = summaries[offset:offset + limit]
    return summaries


def expiring_lots(db: Session, days: int) -> list[ExpiringLot]:
    """Lots that still hold stock and expire within `days` days, or already expired."""
    today = datetime.now(UTC).date()
    cutoff = today + timedelta(days=days)
    total = func.sum(StockLevel.quantity)
    rows = db.execute(
        select(Lot, Product, total)
        .join(Product, Product.id == Lot.product_id)
        .join(StockLevel, StockLevel.lot_id == Lot.id)
        .where(Lot.expiry_date.is_not(None), Lot.expiry_date <= cutoff)
        .group_by(Lot.id, Product.id)
        .having(total > 0)
        .order_by(Lot.expiry_date, Lot.id)
    ).all()
    return [
        ExpiringLot(
            lot_id=lot.id, lot_number=lot.lot_number, product_id=p.id, product_sku=p.sku,
            product_name=p.name, unit=p.unit, expiry_date=lot.expiry_date,
            days_left=(lot.expiry_date - today).days, expired=lot.expiry_date < today,
            quantity=qty,
        )
        for lot, p, qty in rows
    ]
