from fastapi import APIRouter, Query
from sqlalchemy import select

from app.deps import DB, AdminUser, get_or_404
from app.errors import Conflict
from app.models import User
from app.schemas import UserCreate, UserOut, UserUpdate
from app.security import hash_password
from app.services import users as users_service

router = APIRouter(prefix="/users", tags=["Users (admin only)"])


@router.post("", response_model=UserOut, status_code=201)
def create_user(body: UserCreate, db: DB, _: AdminUser):
    return users_service.create_user(
        db, username=body.username, password=body.password, role=body.role,
        full_name=body.full_name,
    )


@router.get("", response_model=list[UserOut])
def list_users(db: DB, _: AdminUser, limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    return db.scalars(select(User).order_by(User.username).limit(limit).offset(offset)).all()


@router.get("/{user_id}", response_model=UserOut)
def get_user(user_id: int, db: DB, _: AdminUser):
    return get_or_404(db, User, user_id, "User")


@router.patch("/{user_id}", response_model=UserOut)
def update_user(user_id: int, body: UserUpdate, db: DB, admin: AdminUser):
    user = get_or_404(db, User, user_id, "User")
    changes = body.model_dump(exclude_unset=True)
    if user.id == admin.id and ("role" in changes or changes.get("is_active") is False):
        # Stops an admin from locking everyone out by accident.
        raise Conflict("You cannot change your own role or deactivate yourself")
    if "password" in changes:
        user.hashed_password = hash_password(changes.pop("password"))
    for field, value in changes.items():
        setattr(user, field, value)
    db.commit()
    return user
