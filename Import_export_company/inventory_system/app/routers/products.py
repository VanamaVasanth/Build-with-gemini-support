from fastapi import APIRouter, Query
from sqlalchemy import func, select

from app.deps import DB, ManagerUser, StaffUser, commit_or_conflict, get_or_404
from app.errors import Conflict
from app.models import Lot, Product
from app.schemas import ProductCreate, ProductOut, ProductUpdate
from app.utils import like_pattern

router = APIRouter(prefix="/products", tags=["Products"])


@router.get("", response_model=list[ProductOut], summary="List products")
def list_products(
    db: DB,
    _: StaffUser,
    category: str | None = None,
    q: str | None = Query(None, max_length=100, description="Search name or SKU"),
    include_inactive: bool = False,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = select(Product).order_by(Product.category, Product.name).limit(limit).offset(offset)
    if category:
        stmt = stmt.where(func.lower(Product.category) == category.lower())
    if q:
        pattern = like_pattern(q)
        stmt = stmt.where(Product.name.ilike(pattern, escape="\\") | Product.sku.ilike(pattern, escape="\\"))
    if not include_inactive:
        stmt = stmt.where(Product.is_active.is_(True))
    return db.scalars(stmt).all()


@router.post("", response_model=ProductOut, status_code=201)
def create_product(body: ProductCreate, db: DB, _: ManagerUser):
    product = Product(**body.model_dump())
    db.add(product)
    commit_or_conflict(db, f"SKU '{body.sku}' already exists")
    return product


@router.get("/{product_id}", response_model=ProductOut)
def get_product(product_id: int, db: DB, _: StaffUser):
    return get_or_404(db, Product, product_id, "Product")


@router.patch("/{product_id}", response_model=ProductOut, summary="Update or deactivate a product")
def update_product(product_id: int, body: ProductUpdate, db: DB, _: ManagerUser):
    product = get_or_404(db, Product, product_id, "Product")
    changes = body.model_dump(exclude_unset=True)
    if "unit" in changes and changes["unit"] != product.unit:
        # Existing quantities are in the old unit, so changing it would silently change their meaning.
        has_lots = db.scalar(select(func.count()).select_from(Lot).where(Lot.product_id == product.id))
        if has_lots:
            raise Conflict("The unit cannot change once the product has lots")
    for field, value in changes.items():
        setattr(product, field, value)
    db.commit()
    return product
