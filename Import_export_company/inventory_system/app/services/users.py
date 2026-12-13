from sqlalchemy import select
from sqlalchemy.orm import Session

from app.enums import Role
from app.errors import Conflict, Invalid
from app.models import User
from app.security import MIN_PASSWORD_LENGTH, hash_password


def create_user(db: Session, *, username: str, password: str, role: Role = Role.staff,
                full_name: str = "") -> User:
    username = username.strip().lower()
    if len(password) < MIN_PASSWORD_LENGTH:
        raise Invalid(f"Password must be at least {MIN_PASSWORD_LENGTH} characters")
    if db.scalar(select(User.id).where(User.username == username)) is not None:
        raise Conflict(f"Username '{username}' is already taken")
    user = User(username=username, full_name=full_name, role=role,
                hashed_password=hash_password(password))
    db.add(user)
    db.commit()
    return user
