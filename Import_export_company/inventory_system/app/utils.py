import re
from datetime import UTC, datetime


def utcnow() -> datetime:
    return datetime.now(UTC)


def slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return slug[:80].strip("-") or "entry"


def like_pattern(text: str) -> str:
    """Build a contains-pattern for ILIKE, escaping the wildcard characters in user input.
    Use together with escape="\\\\"."""
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"
