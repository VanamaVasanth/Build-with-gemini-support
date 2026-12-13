"""The cookbook: guides, procedures and recipes, each marked public or private.

Two routers over the same table:
* /public/cookbook  needs no login and can only ever return entries marked public.
* /cookbook         needs a login. Staff can read everything, managers can write.

The public router never trusts a visibility filter from the caller. It always adds
`visibility = public` itself, and it answers 404 (not 403) for private entries so the
existence of internal material is not revealed.
"""
from fastapi import APIRouter, Query, Response
from sqlalchemy import select

from app.deps import DB, ManagerUser, StaffUser, commit_or_conflict, get_or_404
from app.enums import Visibility
from app.models import CookbookEntry, CookbookTag
from app.schemas import (
    CookbookCreate,
    CookbookListItem,
    CookbookOut,
    CookbookPublicListItem,
    CookbookPublicOut,
    CookbookUpdate,
)
from app.services import cookbook as cookbook_service
from app.utils import slugify, utcnow

router = APIRouter(prefix="/cookbook", tags=["Cookbook (internal)"])
public_router = APIRouter(prefix="/public/cookbook", tags=["Cookbook (public, no login)"])

PUBLIC_CACHE = "public, max-age=60"


RESERVED_SLUGS = {"categories"}  # paths used by the public router itself


def _unique_slug(db, title: str) -> str:
    base = slugify(title)
    slug, n = base, 2
    while slug in RESERVED_SLUGS or (
        db.scalar(select(CookbookEntry.id).where(CookbookEntry.slug == slug)) is not None
    ):
        slug = f"{base[:90]}-{n}"
        n += 1
    return slug


def _set_tags(entry: CookbookEntry, tags: list[str]) -> None:
    wanted = set(tags)
    entry.tag_rows[:] = [row for row in entry.tag_rows if row.tag in wanted]
    present = {row.tag for row in entry.tag_rows}
    entry.tag_rows.extend(CookbookTag(tag=t) for t in tags if t not in present)


# ---------------------------------------------------------------- public
@public_router.get("", response_model=list[CookbookPublicListItem],
                   summary="List public entries")
def public_list(
    response: Response,
    db: DB,
    q: str | None = Query(None, max_length=100),
    category: str | None = Query(None, max_length=60),
    tag: str | None = Query(None, max_length=40),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
):
    response.headers["Cache-Control"] = PUBLIC_CACHE
    return cookbook_service.list_public(db, q=q, category=category, tag=tag, limit=limit, offset=offset)


@public_router.get("/categories", response_model=list[str], summary="Categories that have public entries")
def public_categories(response: Response, db: DB):
    response.headers["Cache-Control"] = PUBLIC_CACHE
    return cookbook_service.public_categories(db)


@public_router.get("/{slug}", response_model=CookbookPublicOut, summary="Read one public entry")
def public_get(slug: str, response: Response, db: DB):
    entry = cookbook_service.get_public(db, slug)
    response.headers["Cache-Control"] = PUBLIC_CACHE
    return entry

# -------------------------------------------------------------- internal
@router.get("", response_model=list[CookbookListItem], summary="List all entries, public and private")
def list_entries(
    db: DB,
    _: StaffUser,
    visibility: Visibility | None = None,
    q: str | None = Query(None, max_length=100),
    category: str | None = Query(None, max_length=60),
    tag: str | None = Query(None, max_length=40),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    stmt = (
        select(CookbookEntry)
        .order_by(CookbookEntry.updated_at.desc(), CookbookEntry.id.desc())
        .limit(limit)
        .offset(offset)
    )
    if visibility is not None:
        stmt = stmt.where(CookbookEntry.visibility == visibility)
    return db.scalars(cookbook_service.apply_filters(stmt, q, category, tag)).all()


@router.post("", response_model=CookbookOut, status_code=201,
             summary="Create an entry (private unless you set visibility=public)")
def create_entry(body: CookbookCreate, db: DB, user: ManagerUser):
    data = body.model_dump(exclude={"tags"})
    entry = CookbookEntry(**data, slug=_unique_slug(db, body.title), author_id=user.id)
    _set_tags(entry, body.tags)
    db.add(entry)
    commit_or_conflict(db, "Could not generate a unique address for this entry, try again")
    return entry


@router.get("/{entry_id}", response_model=CookbookOut)
def get_entry(entry_id: int, db: DB, _: StaffUser):
    return get_or_404(db, CookbookEntry, entry_id, "Entry")


@router.patch("/{entry_id}", response_model=CookbookOut,
              summary="Edit an entry, or publish and unpublish it with `visibility`")
def update_entry(entry_id: int, body: CookbookUpdate, db: DB, _: ManagerUser):
    entry = get_or_404(db, CookbookEntry, entry_id, "Entry")
    changes = body.model_dump(exclude_unset=True)
    if "tags" in changes:
        _set_tags(entry, changes.pop("tags"))
    # The slug never changes, so links already shared keep working.
    for field, value in changes.items():
        setattr(entry, field, value)
    entry.updated_at = utcnow()
    db.commit()
    return entry


@router.delete("/{entry_id}", status_code=204)
def delete_entry(entry_id: int, db: DB, _: ManagerUser) -> None:
    entry = get_or_404(db, CookbookEntry, entry_id, "Entry")
    db.delete(entry)
    db.commit()
