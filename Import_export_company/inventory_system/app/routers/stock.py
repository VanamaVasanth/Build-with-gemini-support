from datetime import datetime

from fastapi import APIRouter, Query
from sqlalchemy import select

from app.deps import DB, ManagerUser, StaffUser
from app.enums import MovementType
from app.models import Lot, Product, StockLevel, StockMovement, Warehouse
from app.schemas import (
    AdjustmentIn,
    IssueIn,
    MovementOut,
    ReceiptIn,
    StockLevelOut,
    TransferIn,
)
from app.services import stock as stock_service

router = APIRouter(prefix="/stock", tags=["Stock"])


@router.post("/receipts", response_model=MovementOut, status_code=201,
             summary="Receive stock into a warehouse")
def receive(body: ReceiptIn, db: DB, user: StaffUser):
    return stock_service.receive(db, user, **body.model_dump())


@router.post("/issues", response_model=MovementOut, status_code=201,
             summary="Issue stock out of a warehouse (shipment, sale, write-off)")
def issue(body: IssueIn, db: DB, user: StaffUser):
    return stock_service.issue(db, user, **body.model_dump())


@router.post("/transfers", response_model=list[MovementOut], status_code=201,
             summary="Move stock between warehouses")
def transfer(body: TransferIn, db: DB, user: StaffUser):
    out, into = stock_service.transfer(db, user, **body.model_dump())
    return [out, into]


@router.post("/adjustments", response_model=MovementOut, status_code=201,
             summary="Correct stock after a count (managers and admins)")
def adjust(body: AdjustmentIn, db: DB, user: ManagerUser):
    return stock_service.adjust(db, user, **body.model_dump())


@router.get("/levels", response_model=list[StockLevelOut], summary="Current stock by lot and warehouse")
def levels(
    db: DB,
    _: StaffUser,
    product_id: int | None = None,
    warehouse_id: int | None = None,
    lot_id: int | None = None,
    include_zero: bool = False,
    limit: int = Query(100, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = (
        select(StockLevel, Lot, Product, Warehouse)
        .join(Lot, StockLevel.lot_id == Lot.id)
        .join(Product, Lot.product_id == Product.id)
        .join(Warehouse, StockLevel.warehouse_id == Warehouse.id)
        .order_by(Product.name, Lot.lot_number, Warehouse.code)
        .limit(limit)
        .offset(offset)
    )
    if product_id is not None:
        stmt = stmt.where(Product.id == product_id)
    if warehouse_id is not None:
        stmt = stmt.where(StockLevel.warehouse_id == warehouse_id)
    if lot_id is not None:
        stmt = stmt.where(StockLevel.lot_id == lot_id)
    if not include_zero:
        stmt = stmt.where(StockLevel.quantity > 0)
    return [
        StockLevelOut(
            lot_id=lot.id, lot_number=lot.lot_number, expiry_date=lot.expiry_date,
            product_id=product.id, product_sku=product.sku, product_name=product.name,
            unit=product.unit, warehouse_id=warehouse.id, warehouse_code=warehouse.code,
            quantity=level.quantity,
        )
        for level, lot, product, warehouse in db.execute(stmt).all()
    ]


@router.get("/movements", response_model=list[MovementOut], summary="Movement ledger, newest first")
def movements(
    db: DB,
    _: StaffUser,
    lot_id: int | None = None,
    warehouse_id: int | None = None,
    product_id: int | None = None,
    movement_type: MovementType | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    limit: int = Query(100, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = select(StockMovement).order_by(StockMovement.id.desc()).limit(limit).offset(offset)
    if lot_id is not None:
        stmt = stmt.where(StockMovement.lot_id == lot_id)
    if warehouse_id is not None:
        stmt = stmt.where(StockMovement.warehouse_id == warehouse_id)
    if product_id is not None:
        stmt = stmt.join(Lot, Lot.id == StockMovement.lot_id).where(Lot.product_id == product_id)
    if movement_type is not None:
        stmt = stmt.where(StockMovement.movement_type == movement_type)
    if since is not None:
        stmt = stmt.where(StockMovement.created_at >= since)
    if until is not None:
        stmt = stmt.where(StockMovement.created_at <= until)
    return db.scalars(stmt).all()
