"""Database tables.

Quantities are stored as whole numbers of 1/1000 of a unit (so 12.5 tons is stored as 12500).
This keeps stock arithmetic exact on every database. Floats would drift, for example
0.3 - 0.1 - 0.2 is not 0 in floating point.
"""
from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy import Enum as SAEnum
from sqlalchemy.orm import Mapped, mapped_column, relationship
from sqlalchemy.types import TypeDecorator

from app.database import Base
from app.enums import CertificateType, MovementType, Role, Unit, Visibility
from app.utils import utcnow

_SCALE = 1000


class Quantity(TypeDecorator):
    """Decimal with up to 3 decimal places, stored as an integer count of thousandths."""

    impl = BigInteger
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        number = value if isinstance(value, Decimal) else Decimal(str(value))
        scaled = number * _SCALE
        if scaled != scaled.to_integral_value():
            raise ValueError("Quantities allow at most 3 decimal places")
        return int(scaled)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        return Decimal(int(value)).scaleb(-3)


class UTCDateTime(TypeDecorator):
    """Timezone-aware UTC datetimes on every database (SQLite drops the timezone)."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        if value.tzinfo is None:
            value = value.replace(tzinfo=UTC)
        return value.astimezone(UTC)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _enum(enum_cls):
    return SAEnum(enum_cls, native_enum=False, length=20)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(50), unique=True, index=True)
    full_name: Mapped[str] = mapped_column(String(120), default="")
    hashed_password: Mapped[str] = mapped_column(String(255))
    role: Mapped[Role] = mapped_column(_enum(Role), default=Role.staff)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class ApiKey(Base):
    """A private key for applications that read inventory through the MCP server.

    Only a SHA-256 hash is stored. The key itself is shown once, when it is created.
    """

    __tablename__ = "api_keys"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(80))  # which application this key belongs to
    key_prefix: Mapped[str] = mapped_column(String(16))  # first characters, to recognise a key in lists
    key_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class Product(Base):
    __tablename__ = "products"

    id: Mapped[int] = mapped_column(primary_key=True)
    sku: Mapped[str] = mapped_column(String(40), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(120))
    category: Mapped[str] = mapped_column(String(60), index=True)
    description: Mapped[str] = mapped_column(Text, default="")
    unit: Mapped[Unit] = mapped_column(_enum(Unit))  # every quantity of this product is in this unit
    reorder_level: Mapped[Decimal] = mapped_column(Quantity, default=Decimal("0"))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Warehouse(Base):
    __tablename__ = "warehouses"

    id: Mapped[int] = mapped_column(primary_key=True)
    code: Mapped[str] = mapped_column(String(20), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(120))
    address: Mapped[str] = mapped_column(Text, default="")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)


class Lot(Base):
    """One batch of a product, with its own origin and quality data."""

    __tablename__ = "lots"
    __table_args__ = (UniqueConstraint("product_id", "lot_number", name="uq_lot_product_number"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    product_id: Mapped[int] = mapped_column(ForeignKey("products.id"), index=True)
    lot_number: Mapped[str] = mapped_column(String(60))
    origin: Mapped[str] = mapped_column(String(100), default="")
    supplier: Mapped[str] = mapped_column(String(120), default="")
    expiry_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    specs: Mapped[dict] = mapped_column(JSON, default=dict)
    notes: Mapped[str] = mapped_column(Text, default="")
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)

    product: Mapped[Product] = relationship()


class StockLevel(Base):
    """Current quantity of one lot in one warehouse. Never negative."""

    __tablename__ = "stock_levels"
    __table_args__ = (CheckConstraint("quantity >= 0", name="ck_stock_non_negative"),)

    lot_id: Mapped[int] = mapped_column(ForeignKey("lots.id"), primary_key=True)
    warehouse_id: Mapped[int] = mapped_column(ForeignKey("warehouses.id"), primary_key=True)
    quantity: Mapped[Decimal] = mapped_column(Quantity, default=Decimal("0"))


class StockMovement(Base):
    """Append-only ledger. Every change to a StockLevel has a row here."""

    __tablename__ = "stock_movements"

    id: Mapped[int] = mapped_column(primary_key=True)
    lot_id: Mapped[int] = mapped_column(ForeignKey("lots.id"), index=True)
    warehouse_id: Mapped[int] = mapped_column(ForeignKey("warehouses.id"), index=True)
    movement_type: Mapped[MovementType] = mapped_column(_enum(MovementType), index=True)
    quantity: Mapped[Decimal] = mapped_column(Quantity)  # signed: negative when stock leaves
    reference: Mapped[str] = mapped_column(String(100), default="")  # PO, invoice or shipment number
    note: Mapped[str] = mapped_column(Text, default="")
    transfer_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow, index=True)


class Certificate(Base):
    """An uploaded certificate document, for the whole company, one product or one lot.

    The file itself lives on disk under a random name (see services/certificates.py).
    """

    __tablename__ = "certificates"

    id: Mapped[int] = mapped_column(primary_key=True)
    title: Mapped[str] = mapped_column(String(200))
    certificate_type: Mapped[CertificateType] = mapped_column(_enum(CertificateType), index=True)
    certificate_number: Mapped[str] = mapped_column(String(100), default="")  # the issuer's reference
    issuer: Mapped[str] = mapped_column(String(150), default="")
    issue_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    expiry_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    # Neither set: the certificate covers the company. A lot also sets its product.
    product_id: Mapped[int | None] = mapped_column(ForeignKey("products.id"), nullable=True, index=True)
    lot_id: Mapped[int | None] = mapped_column(ForeignKey("lots.id"), nullable=True, index=True)
    visibility: Mapped[Visibility] = mapped_column(
        _enum(Visibility), default=Visibility.private, index=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)  # false = withdrawn
    notes: Mapped[str] = mapped_column(Text, default="")

    original_filename: Mapped[str] = mapped_column(String(255))
    content_type: Mapped[str] = mapped_column(String(100))
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    sha256: Mapped[str] = mapped_column(String(64))
    storage_name: Mapped[str] = mapped_column(String(64), unique=True)

    uploaded_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)

    product: Mapped[Product | None] = relationship()
    lot: Mapped[Lot | None] = relationship()

    @property
    def status(self) -> str:
        """withdrawn, expired or valid. A certificate is still valid on its expiry date."""
        if not self.is_active:
            return "withdrawn"
        if self.expiry_date is not None and self.expiry_date < datetime.now(UTC).date():
            return "expired"
        return "valid"


class CookbookTag(Base):
    __tablename__ = "cookbook_tags"

    entry_id: Mapped[int] = mapped_column(
        ForeignKey("cookbook_entries.id", ondelete="CASCADE"), primary_key=True
    )
    tag: Mapped[str] = mapped_column(String(40), primary_key=True, index=True)


class CookbookEntry(Base):
    __tablename__ = "cookbook_entries"

    id: Mapped[int] = mapped_column(primary_key=True)
    slug: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    title: Mapped[str] = mapped_column(String(200))
    summary: Mapped[str] = mapped_column(String(500), default="")
    body: Mapped[str] = mapped_column(Text)  # Markdown, stored and returned as plain text
    category: Mapped[str] = mapped_column(String(60), index=True)
    visibility: Mapped[Visibility] = mapped_column(
        _enum(Visibility), default=Visibility.private, index=True
    )
    author_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utcnow)

    tag_rows: Mapped[list[CookbookTag]] = relationship(
        cascade="all, delete-orphan", lazy="selectin"
    )

    @property
    def tags(self) -> list[str]:
        return sorted(row.tag for row in self.tag_rows)
