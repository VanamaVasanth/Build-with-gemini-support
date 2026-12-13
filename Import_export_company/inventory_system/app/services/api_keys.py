"""Private API keys for applications that read inventory through MCP.

A key is 256 bits of randomness, so a plain SHA-256 hash is enough to store it safely
(slow password hashes only matter for guessable secrets). Looking a key up is one
indexed query on the hash.
"""
import hashlib
import secrets
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.errors import Invalid, NotFound
from app.models import ApiKey
from app.utils import utcnow

KEY_PREFIX = "mtk_"
MAX_KEY_LENGTH = 200  # anything longer is junk, so do not hash it


def hash_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def create_api_key(db: Session, *, name: str, expires_in_days: int | None = None) -> tuple[ApiKey, str]:
    """Returns the stored record and the raw key. The raw key cannot be recovered later."""
    name = name.strip()
    if not 1 <= len(name) <= 80:
        raise Invalid("Key name must be 1 to 80 characters")
    if expires_in_days is not None and expires_in_days < 1:
        raise Invalid("Expiry must be at least 1 day")
    raw_key = KEY_PREFIX + secrets.token_urlsafe(32)
    record = ApiKey(
        name=name,
        key_prefix=raw_key[:12],
        key_hash=hash_key(raw_key),
        expires_at=utcnow() + timedelta(days=expires_in_days) if expires_in_days else None,
    )
    db.add(record)
    db.commit()
    return record, raw_key


def verify_api_key(db: Session, raw_key: str) -> ApiKey | None:
    """The key's record if it exists, is not revoked and has not expired, otherwise None."""
    if not raw_key or len(raw_key) > MAX_KEY_LENGTH:
        return None
    record = db.scalar(select(ApiKey).where(ApiKey.key_hash == hash_key(raw_key)))
    if record is None or record.revoked_at is not None:
        return None
    if record.expires_at is not None and record.expires_at <= utcnow():
        return None
    return record


def revoke_api_key(db: Session, key_id: int) -> ApiKey:
    record = db.get(ApiKey, key_id)
    if record is None:
        raise NotFound(f"No API key with id {key_id}")
    if record.revoked_at is None:
        record.revoked_at = utcnow()
        db.commit()
    return record


def list_api_keys(db: Session) -> list[ApiKey]:
    return list(db.scalars(select(ApiKey).order_by(ApiKey.id)))


def key_status(record: ApiKey) -> str:
    if record.revoked_at is not None:
        return "revoked"
    if record.expires_at is not None and record.expires_at <= utcnow():
        return "expired"
    return "active"
