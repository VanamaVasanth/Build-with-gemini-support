"""Cookbook queries shared by the REST API and the MCP server.

Everything that decides what the public may see lives here, once. Any caller that
has no login (the public REST routes, anonymous MCP clients) must go through
`list_public`, `get_public` or `public_categories`, which always add
`visibility = public` themselves.
"""
from sqlalchemy import Select, func, select
from sqlalchemy.orm import Session

from app.enums import Visibility
from app.errors import NotFound
from app.models import CookbookEntry, CookbookTag
from app.utils import like_pattern


def apply_filters(stmt: Select, q: str | None, category: str | None, tag: str | None) -> Select:
    if q:
        pattern = like_pattern(q)
        stmt = stmt.where(
            CookbookEntry.title.ilike(pattern, escape="\\")
            | CookbookEntry.summary.ilike(pattern, escape="\\")
            | CookbookEntry.body.ilike(pattern, escape="\\")
        )
    if category:
        stmt = stmt.where(func.lower(CookbookEntry.category) == category.lower())
    if tag:
        stmt = stmt.where(CookbookEntry.tag_rows.any(CookbookTag.tag == tag.strip().lower()))
    return stmt


def list_public(db: Session, *, q: str | None = None, category: str | None = None,
                tag: str | None = None, limit: int = 20, offset: int = 0) -> list[CookbookEntry]:
    stmt = (
        select(CookbookEntry)
        .where(CookbookEntry.visibility == Visibility.public)
        .order_by(CookbookEntry.updated_at.desc(), CookbookEntry.id.desc())
        .limit(limit)
        .offset(offset)
    )
    return list(db.scalars(apply_filters(stmt, q, category, tag)))


def get_public(db: Session, slug: str) -> CookbookEntry:
    """404 for private entries as well as missing ones, so their existence is not revealed."""
    entry = db.scalar(
        select(CookbookEntry).where(
            CookbookEntry.slug == slug, CookbookEntry.visibility == Visibility.public
        )
    )
    if entry is None:
        raise NotFound("Entry not found")
    return entry


def public_categories(db: Session) -> list[str]:
    return list(db.scalars(
        select(CookbookEntry.category)
        .where(CookbookEntry.visibility == Visibility.public)
        .distinct()
        .order_by(CookbookEntry.category)
    ))
