from decimal import Decimal

from fastapi import APIRouter, Query
from sqlalchemy import select

from app.deps import DB, StaffUser, commit_or_conflict, get_or_404
from app.errors import Conflict
from app.models import Lot, Product, StockLevel, Warehouse
from app.schemas import LotCreate, LotDetail, LotOut, LotStock, LotUpdate

router = APIRouter(prefix="/lots", tags=["Lots"])


def _detail(db, lot: Lot) -> LotDetail:
    rows = db.execute(
        select(StockLevel.warehouse_id, Warehouse.code, StockLevel.quantity)
        .join(Warehouse, Warehouse.id == StockLevel.warehouse_id)
        .where(StockLevel.lot_id == lot.id, StockLevel.quantity > 0)
        .order_by(Warehouse.code)
    ).all()
    stock = [LotStock(warehouse_id=w, warehouse_code=c, quantity=q) for w, c, q in rows]
    return LotDetail(
        **LotOut.model_validate(lot).model_dump(),
        total_quantity=sum((s.quantity for s in stock), Decimal("0.000")),
        stock=stock,
    )


@router.get("", response_model=list[LotOut])
def list_lots(
    db: DB,
    _: StaffUser,
    product_id: int | None = None,
    lot_number: str | None = Query(None, max_length=60, description="Exact lot number"),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = select(Lot).order_by(Lot.id.desc()).limit(limit).offset(offset)
    if product_id is not None:
        stmt = stmt.where(Lot.product_id == product_id)
    if lot_number:
        stmt = stmt.where(Lot.lot_number == lot_number)
    return db.scalars(stmt).all()


@router.post("", response_model=LotOut, status_code=201, summary="Register a lot (then receive stock into it)")
def create_lot(body: LotCreate, db: DB, user: StaffUser):
    product = get_or_404(db, Product, body.product_id, "Product")
    if not product.is_active:
        raise Conflict(f"Product {product.sku} is inactive")
    lot = Lot(**body.model_dump(), created_by=user.id)
    db.add(lot)
    commit_or_conflict(db, f"Lot '{body.lot_number}' already exists for product {product.sku}")
    return lot


@router.get("/{lot_id}", response_model=LotDetail, summary="A lot with its stock in each warehouse")
def get_lot(lot_id: int, db: DB, _: StaffUser):
    return _detail(db, get_or_404(db, Lot, lot_id, "Lot"))


@router.patch("/{lot_id}", response_model=LotOut, summary="Edit lot details (not product or lot number)")
def update_lot(lot_id: int, body: LotUpdate, db: DB, _: StaffUser):
    lot = get_or_404(db, Lot, lot_id, "Lot")
    for field, value in body.model_dump(exclude_unset=True).items():
        setattr(lot, field, value)
    db.commit()
    return lot
