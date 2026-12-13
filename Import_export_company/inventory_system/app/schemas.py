"""Request and response shapes.

Quantities go out as decimal strings (for example "12.500") so clients never lose precision.
They can be sent as numbers or strings, with at most 3 decimal places.
"""
import re
from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, ClassVar, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    PlainSerializer,
    field_validator,
    model_validator,
)

from app.enums import CertificateType, MovementType, Role, Unit, Visibility
from app.security import MIN_PASSWORD_LENGTH

Qty = Annotated[Decimal, Field(ge=0, max_digits=15, decimal_places=3)]
PositiveQty = Annotated[Decimal, Field(gt=0, max_digits=15, decimal_places=3)]
SignedQty = Annotated[Decimal, Field(max_digits=15, decimal_places=3)]
# Quantities in responses always show 3 decimals, e.g. "10.000".
OutQty = Annotated[Decimal, PlainSerializer(lambda d: f"{d:.3f}", return_type=str, when_used="json")]


class InModel(BaseModel):
    """Base for request bodies: trims whitespace and rejects unknown fields."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")


class UpdateModel(InModel):
    """Base for PATCH bodies. Fields can be left out, but cannot be sent as null
    unless listed in 
ullable_fields."""

    nullable_fields: ClassVar[frozenset[str]] = frozenset()

    @model_validator(mode="after")
    def _reject_null(self):
        for name in self.model_fields_set:
            if getattr(self, name) is None and name not in self.nullable_fields:
                raise ValueError(f"{name} cannot be null")
        return self


class OutModel(BaseModel):
    model_config = ConfigDict(from_attributes=True)


# ---------- Auth and users ----------
class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"


class UserCreate(InModel):
    username: str = Field(min_length=3, max_length=50, pattern=r"^[A-Za-z0-9_.-]+$")
    full_name: str = Field(default="", max_length=120)
    password: str = Field(min_length=MIN_PASSWORD_LENGTH, max_length=128)
    role: Role = Role.staff

    @field_validator("username")
    @classmethod
    def _lower(cls, v: str) -> str:
        return v.lower()


class UserUpdate(UpdateModel):
    full_name: str | None = Field(default=None, max_length=120)
    role: Role | None = None
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=MIN_PASSWORD_LENGTH, max_length=128)


class PasswordChange(InModel):
    current_password: str = Field(max_length=128)
    new_password: str = Field(min_length=MIN_PASSWORD_LENGTH, max_length=128)


class UserOut(OutModel):
    id: int
    username: str
    full_name: str
    role: Role
    is_active: bool
    created_at: datetime


# ---------- Products and warehouses ----------
class ProductCreate(InModel):
    sku: str = Field(min_length=2, max_length=40, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    name: str = Field(min_length=1, max_length=120)
    category: str = Field(min_length=1, max_length=60)
    description: str = Field(default="", max_length=2000)
    unit: Unit
    reorder_level: Qty = Decimal("0")

    @field_validator("sku")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.upper()


class ProductUpdate(UpdateModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    category: str | None = Field(default=None, min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=2000)
    unit: Unit | None = None
    reorder_level: Qty | None = None
    is_active: bool | None = None


class ProductOut(OutModel):
    id: int
    sku: str
    name: str
    category: str
    description: str
    unit: Unit
    reorder_level: OutQty
    is_active: bool
    created_at: datetime


class WarehouseCreate(InModel):
    code: str = Field(min_length=2, max_length=20, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    name: str = Field(min_length=1, max_length=120)
    address: str = Field(default="", max_length=1000)

    @field_validator("code")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.upper()


class WarehouseUpdate(UpdateModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    address: str | None = Field(default=None, max_length=1000)
    is_active: bool | None = None


class WarehouseOut(OutModel):
    id: int
    code: str
    name: str
    address: str
    is_active: bool
    created_at: datetime


# ---------- Lots ----------
def _check_specs(value: dict) -> dict:
    if len(value) > 30:
        raise ValueError("specs can have at most 30 entries")
    for key, item in value.items():
        if not key or len(key) > 60:
            raise ValueError("spec names must be 1 to 60 characters")
        if isinstance(item, str) and len(item) > 200:
            raise ValueError("spec text values can be at most 200 characters")
    return value


Specs = Annotated[dict[str, str | float], AfterValidator(_check_specs)]


class LotCreate(InModel):
    product_id: int
    lot_number: str = Field(min_length=1, max_length=60)
    origin: str = Field(default="", max_length=100)
    supplier: str = Field(default="", max_length=120)
    expiry_date: date | None = None
    specs: Specs = Field(default_factory=dict, description='Quality data, e.g. {"moisture_pct": 13.5}')
    notes: str = Field(default="", max_length=2000)


class LotUpdate(UpdateModel):
    nullable_fields: ClassVar[frozenset[str]] = frozenset({"expiry_date"})
    origin: str | None = Field(default=None, max_length=100)
    supplier: str | None = Field(default=None, max_length=120)
    expiry_date: date | None = None
    specs: Specs | None = None
    notes: str | None = Field(default=None, max_length=2000)


class LotOut(OutModel):
    id: int
    product_id: int
    lot_number: str
    origin: str
    supplier: str
    expiry_date: date | None
    specs: dict
    notes: str
    created_at: datetime


class LotStock(BaseModel):
    warehouse_id: int
    warehouse_code: str
    quantity: OutQty


class LotDetail(LotOut):
    total_quantity: OutQty
    stock: list[LotStock]


# ---------- Stock ----------
class _MovementIn(InModel):
    lot_id: int
    reference: str = Field(default="", max_length=100, description="PO, invoice or shipment number")
    note: str = Field(default="", max_length=500)


class ReceiptIn(_MovementIn):
    warehouse_id: int
    quantity: PositiveQty


class IssueIn(_MovementIn):
    warehouse_id: int
    quantity: PositiveQty


class TransferIn(_MovementIn):
    from_warehouse_id: int
    to_warehouse_id: int
    quantity: PositiveQty


class AdjustmentIn(_MovementIn):
    warehouse_id: int
    quantity: SignedQty = Field(description="Positive adds stock, negative removes it")
    reason: str = Field(min_length=3, max_length=500)

    @field_validator("quantity")
    @classmethod
    def _not_zero(cls, v: Decimal) -> Decimal:
        if v == 0:
            raise ValueError("quantity cannot be zero")
        return v


class MovementOut(OutModel):
    id: int
    lot_id: int
    warehouse_id: int
    movement_type: MovementType
    quantity: OutQty
    reference: str
    note: str
    transfer_id: str | None
    created_by: int | None
    created_at: datetime


class StockLevelOut(BaseModel):
    lot_id: int
    lot_number: str
    expiry_date: date | None
    product_id: int
    product_sku: str
    product_name: str
    unit: Unit
    warehouse_id: int
    warehouse_code: str
    quantity: OutQty


# ---------- Reports ----------
class ProductStockSummary(BaseModel):
    product_id: int
    sku: str
    name: str
    category: str
    unit: Unit
    total_quantity: OutQty
    reorder_level: OutQty
    below_reorder_level: bool


class ExpiringLot(BaseModel):
    lot_id: int
    lot_number: str
    product_id: int
    product_sku: str
    product_name: str
    unit: Unit
    expiry_date: date
    days_left: int
    expired: bool
    quantity: OutQty


# ---------- Certificates ----------
def _blank_to_none(value):
    """HTML forms send empty fields as empty strings."""
    return None if isinstance(value, str) and not value.strip() else value


class CertificateForm(InModel):
    """The text fields sent alongside the uploaded file (multipart form)."""

    title: str = Field(min_length=1, max_length=200, description="For example: ISO 22000 certificate")
    certificate_type: CertificateType
    certificate_number: str = Field(default="", max_length=100, description="The issuer's reference number")
    issuer: str = Field(default="", max_length=150, description="Who issued it")
    issue_date: date | None = None
    expiry_date: date | None = None
    product_id: int | None = Field(default=None, description="Leave empty for a company-wide certificate")
    lot_id: int | None = Field(default=None, description="For a certificate covering one lot")
    visibility: Visibility = Field(
        default=Visibility.private,
        description="private (default): staff and applications with an API key. "
                    "public: any application, no key needed.",
    )
    notes: str = Field(default="", max_length=2000, description="Internal. Never sent to applications.")

    _blanks = field_validator("issue_date", "expiry_date", "product_id", "lot_id", mode="before")(_blank_to_none)

    @model_validator(mode="after")
    def _dates_in_order(self):
        if self.issue_date and self.expiry_date and self.expiry_date < self.issue_date:
            raise ValueError("expiry_date cannot be before issue_date")
        return self


class CertificateUpdate(UpdateModel):
    nullable_fields: ClassVar[frozenset[str]] = frozenset({"issue_date", "expiry_date"})

    title: str | None = Field(default=None, min_length=1, max_length=200)
    certificate_number: str | None = Field(default=None, max_length=100)
    issuer: str | None = Field(default=None, max_length=150)
    issue_date: date | None = None
    expiry_date: date | None = None
    visibility: Visibility | None = None
    is_active: bool | None = Field(default=None, description="false withdraws the certificate")
    notes: str | None = Field(default=None, max_length=2000)


class CertificateFileInfo(BaseModel):
    filename: str
    content_type: str
    size_bytes: int
    sha256: str = Field(description="SHA-256 of the file, so a receiver can verify it")


class CertificateOut(BaseModel):
    """Full record, for signed-in staff."""

    id: int
    title: str
    certificate_type: CertificateType
    certificate_number: str
    issuer: str
    issue_date: date | None
    expiry_date: date | None
    product_id: int | None
    lot_id: int | None
    visibility: Visibility
    is_active: bool
    status: Literal["valid", "expired", "withdrawn"]
    notes: str
    file: CertificateFileInfo
    uploaded_by: int | None
    created_at: datetime
    updated_at: datetime


class CertificateInfo(BaseModel):
    """What applications see through MCP. No internal notes and no uploader."""

    id: int
    title: str
    certificate_type: CertificateType
    certificate_number: str
    issuer: str
    issue_date: date | None
    expiry_date: date | None
    days_until_expiry: int | None = Field(description="Negative if expired. Null if it does not expire.")
    status: Literal["valid", "expired"]
    scope: Literal["company", "product", "lot"]
    product_sku: str | None
    product_name: str | None
    lot_number: str | None
    visibility: Visibility
    file: CertificateFileInfo


# ---------- Availability (returned by the MCP server) ----------
class WarehouseStock(BaseModel):
    warehouse_code: str
    warehouse_name: str
    quantity: OutQty


class LotAvailability(BaseModel):
    """One lot that has stock, with where it is held."""

    sku: str
    product_name: str
    category: str
    unit: Unit
    lot_number: str
    origin: str
    supplier: str
    expiry_date: date | None
    specs: dict
    total_quantity: OutQty
    warehouses: list[WarehouseStock]


class ProductStockDetail(BaseModel):
    product: ProductStockSummary
    lots: list[LotAvailability]


class WarehouseInfo(OutModel):
    code: str
    name: str
    address: str


class WhoAmI(BaseModel):
    access: Literal["public", "inventory_read"]
    key_name: str | None = None
    key_prefix: str | None = None
    expires_at: datetime | None = None


# ---------- Cookbook ----------
_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9 -]*$")


def _clean_tags(tags: list[str]) -> list[str]:
    cleaned: list[str] = []
    for raw in tags:
        tag = re.sub(r"\s+", " ", raw.strip().lower())
        if not (1 <= len(tag) <= 40) or not _TAG_RE.match(tag):
            raise ValueError("tags must be 1 to 40 characters: letters, numbers, spaces or hyphens")
        if tag not in cleaned:
            cleaned.append(tag)
    if len(cleaned) > 10:
        raise ValueError("at most 10 tags")
    return cleaned


Tags = Annotated[list[str], AfterValidator(_clean_tags)]


class CookbookCreate(InModel):
    title: str = Field(min_length=1, max_length=200)
    summary: str = Field(default="", max_length=500)
    body: str = Field(min_length=1, max_length=50_000, description="Markdown text")
    category: str = Field(min_length=1, max_length=60)
    tags: Tags = Field(default_factory=list)
    visibility: Visibility = Field(
        default=Visibility.private,
        description="private (default): staff only. public: anyone can read it without logging in.",
    )


class CookbookUpdate(UpdateModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    summary: str | None = Field(default=None, max_length=500)
    body: str | None = Field(default=None, min_length=1, max_length=50_000)
    category: str | None = Field(default=None, min_length=1, max_length=60)
    tags: Tags | None = None
    visibility: Visibility | None = None


class CookbookListItem(OutModel):
    """Internal list row: no body, includes visibility."""

    id: int
    slug: str
    title: str
    summary: str
    category: str
    tags: list[str]
    visibility: Visibility
    updated_at: datetime


class CookbookOut(CookbookListItem):
    body: str
    author_id: int | None
    created_at: datetime


class CookbookPublicListItem(OutModel):
    """What the world sees in a list: no ids, no visibility, no author."""

    slug: str
    title: str
    summary: str
    category: str
    tags: list[str]
    updated_at: datetime


class CookbookPublicOut(CookbookPublicListItem):
    body: str
