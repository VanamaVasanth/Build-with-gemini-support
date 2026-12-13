"""Stock movements.

Rules enforced here:
* Stock of a lot in a warehouse never goes below zero. The check and the change happen in a
  single conditional UPDATE, so two requests racing for the last tons cannot both succeed.
* Every change to a stock level writes a row to the movement ledger in the same transaction.
* Receipts and transfers in need an active product and an active warehouse. Issues and
  transfers out are always allowed, so stock can still be drained from a retired warehouse.
"""
import uuid
from decimal import Decimal

from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.enums import MovementType
from app.errors import Conflict, InsufficientStock, Invalid, NotFound
from app.models import Lot, StockLevel, StockMovement, User, Warehouse


def _lot(db: Session, lot_id: int, *, needs_active_product: bool) -> Lot:
    lot = db.get(Lot, lot_id)
    if lot is None:
        raise NotFound("Lot not found")
    if needs_active_product and not lot.product.is_active:
        raise Conflict(f"Product {lot.product.sku} is inactive")
    return lot


def _warehouse(db: Session, warehouse_id: int, *, needs_active: bool) -> Warehouse:
    warehouse = db.get(Warehouse, warehouse_id)
    if warehouse is None:
        raise NotFound("Warehouse not found")
    if needs_active and not warehouse.is_active:
        raise Conflict(f"Warehouse {warehouse.code} is inactive")
    return warehouse


def _ensure_level_row(db: Session, lot_id: int, warehouse_id: int) -> None:
    """Create the (lot, warehouse) row at zero if it does not exist. Safe under concurrency."""
    values = {"lot_id": lot_id, "warehouse_id": warehouse_id, "quantity": Decimal("0")}
    dialect = db.get_bind().dialect.name
    if dialect == "sqlite":
        db.execute(sqlite_insert(StockLevel).values(**values).on_conflict_do_nothing())
    elif dialect == "postgresql":
        db.execute(pg_insert(StockLevel).values(**values).on_conflict_do_nothing())
    elif db.get(StockLevel, (lot_id, warehouse_id)) is None:
        db.add(StockLevel(**values))
        db.flush()


def _apply_delta(db: Session, lot_id: int, warehouse_id: int, delta: Decimal) -> None:
    if delta > 0:
        _ensure_level_row(db, lot_id, warehouse_id)
    result = db.execute(
        update(StockLevel)
        .where(
            StockLevel.lot_id == lot_id,
            StockLevel.warehouse_id == warehouse_id,
            StockLevel.quantity + delta >= 0,
        )
        .values(quantity=StockLevel.quantity + delta)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        available = db.scalar(
            select(StockLevel.quantity).where(
                StockLevel.lot_id == lot_id, StockLevel.warehouse_id == warehouse_id
            )
        )
        raise InsufficientStock(
            f"Not enough stock: {available if available is not None else Decimal('0.000')} "
            f"available in this warehouse for this lot"
        )


def _record(
    db: Session,
    *,
    user: User,
    lot_id: int,
    warehouse_id: int,
    movement_type: MovementType,
    delta: Decimal,
    reference: str,
    note: str,
    transfer_id: str | None = None,
) -> StockMovement:
    movement = StockMovement(
        lot_id=lot_id,
        warehouse_id=warehouse_id,
        movement_type=movement_type,
        quantity=delta,
        reference=reference,
        note=note,
        transfer_id=transfer_id,
        created_by=user.id,
    )
    db.add(movement)
    return movement


def receive(db: Session, user: User, *, lot_id: int, warehouse_id: int, quantity: Decimal,
            reference: str = "", note: str = "") -> StockMovement:
    _lot(db, lot_id, needs_active_product=True)
    _warehouse(db, warehouse_id, needs_active=True)
    _apply_delta(db, lot_id, warehouse_id, quantity)
    movement = _record(db, user=user, lot_id=lot_id, warehouse_id=warehouse_id,
                       movement_type=MovementType.receipt, delta=quantity,
                       reference=reference, note=note)
    db.commit()
    return movement


def issue(db: Session, user: User, *, lot_id: int, warehouse_id: int, quantity: Decimal,
          reference: str = "", note: str = "") -> StockMovement:
    _lot(db, lot_id, needs_active_product=False)
    _warehouse(db, warehouse_id, needs_active=False)
    _apply_delta(db, lot_id, warehouse_id, -quantity)
    movement = _record(db, user=user, lot_id=lot_id, warehouse_id=warehouse_id,
                       movement_type=MovementType.issue, delta=-quantity,
                       reference=reference, note=note)
    db.commit()
    return movement


def transfer(db: Session, user: User, *, lot_id: int, from_warehouse_id: int,
             to_warehouse_id: int, quantity: Decimal, reference: str = "",
             note: str = "") -> tuple[StockMovement, StockMovement]:
    if from_warehouse_id == to_warehouse_id:
        raise Invalid("Source and destination warehouse must be different")
    _lot(db, lot_id, needs_active_product=True)
    _warehouse(db, from_warehouse_id, needs_active=False)
    _warehouse(db, to_warehouse_id, needs_active=True)

    transfer_id = str(uuid.uuid4())
    _apply_delta(db, lot_id, from_warehouse_id, -quantity)  # can fail, so it goes first
    _apply_delta(db, lot_id, to_warehouse_id, quantity)
    out = _record(db, user=user, lot_id=lot_id, warehouse_id=from_warehouse_id,
                  movement_type=MovementType.transfer_out, delta=-quantity,
                  reference=reference, note=note, transfer_id=transfer_id)
    into = _record(db, user=user, lot_id=lot_id, warehouse_id=to_warehouse_id,
                   movement_type=MovementType.transfer_in, delta=quantity,
                   reference=reference, note=note, transfer_id=transfer_id)
    db.commit()
    return out, into


def adjust(db: Session, user: User, *, lot_id: int, warehouse_id: int, quantity: Decimal,
           reason: str, reference: str = "", note: str = "") -> StockMovement:
    """Correct stock after a count. `quantity` is signed. The reason is stored with the movement."""
    _lot(db, lot_id, needs_active_product=False)
    _warehouse(db, warehouse_id, needs_active=False)
    _apply_delta(db, lot_id, warehouse_id, quantity)
    full_note = f"{reason}. {note}".strip() if note else reason
    movement = _record(db, user=user, lot_id=lot_id, warehouse_id=warehouse_id,
                       movement_type=MovementType.adjustment, delta=quantity,
                       reference=reference, note=full_note)
    db.commit()
    return movement
