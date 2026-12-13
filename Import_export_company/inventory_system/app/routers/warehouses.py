from fastapi import APIRouter, Query
from sqlalchemy import select

from app.deps import DB, ManagerUser, StaffUser, commit_or_conflict, get_or_404
from app.models import Warehouse
from app.schemas import WarehouseCreate, WarehouseOut, WarehouseUpdate

router = APIRouter(prefix="/warehouses", tags=["Warehouses"])


@router.get("", response_model=list[WarehouseOut])
def list_warehouses(
    db: DB,
    _: StaffUser,
    include_inactive: bool = False,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = select(Warehouse).order_by(Warehouse.code).limit(limit).offset(offset)
    if not include_inactive:
        stmt = stmt.where(Warehouse.is_active.is_(True))
    return db.scalars(stmt).all()


@router.post("", response_model=WarehouseOut, status_code=201)
def create_warehouse(body: WarehouseCreate, db: DB, _: ManagerUser):
    warehouse = Warehouse(**body.model_dump())
    db.add(warehouse)
    commit_or_conflict(db, f"Warehouse code '{body.code}' already exists")
    return warehouse


@router.get("/{warehouse_id}", response_model=WarehouseOut)
def get_warehouse(warehouse_id: int, db: DB, _: StaffUser):
    return get_or_404(db, Warehouse, warehouse_id, "Warehouse")


@router.patch("/{warehouse_id}", response_model=WarehouseOut, summary="Update or deactivate a warehouse")
def update_warehouse(warehouse_id: int, body: WarehouseUpdate, db: DB, _: ManagerUser):
    warehouse = get_or_404(db, Warehouse, warehouse_id, "Warehouse")
    for field, value in body.model_dump(exclude_unset=True).items():
        setattr(warehouse, field, value)
    db.commit()
    return warehouse
