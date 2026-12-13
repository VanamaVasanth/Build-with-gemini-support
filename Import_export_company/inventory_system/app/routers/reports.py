from fastapi import APIRouter, Query

from app.deps import DB, StaffUser
from app.schemas import ExpiringLot, ProductStockSummary
from app.services import reports as reports_service

router = APIRouter(prefix="/reports", tags=["Reports"])


@router.get("/stock-summary", response_model=list[ProductStockSummary],
            summary="Total stock per product across all lots and warehouses")
def stock_summary(db: DB, _: StaffUser):
    return reports_service.product_stock(db)


@router.get("/low-stock", response_model=list[ProductStockSummary],
            summary="Products below their reorder level")
def low_stock(db: DB, _: StaffUser):
    return reports_service.product_stock(db, below_reorder_only=True)


@router.get("/expiring", response_model=list[ExpiringLot],
            summary="Lots that still hold stock and expire within N days (or already expired)")
def expiring(db: DB, _: StaffUser, days: int = Query(30, ge=0, le=3650)):
    return reports_service.expiring_lots(db, days)
