"""Shortcuts for route signatures."""
from typing import Annotated, TypeVar

from fastapi import Depends
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import Base, get_db
from app.enums import Role
from app.errors import Conflict, NotFound
from app.models import User
from app.security import get_current_user, require_role

DB = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]    # any signed-in user
StaffUser = Annotated[User, Depends(require_role(Role.staff))]
ManagerUser = Annotated[User, Depends(require_role(Role.manager))]
AdminUser = Annotated[User, Depends(require_role(Role.admin))]

T = TypeVar("T", bound=Base)


def get_or_404(db: Session, model: type[T], object_id: int, label: str) -> T:
    obj = db.get(model, object_id)
    if obj is None:
        raise NotFound(f"{label} not found")
    return obj


def commit_or_conflict(db: Session, message: str) -> None:
    """Commit, turning a unique-constraint violation into a 409 with a readable message."""
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise Conflict(message) from exc
