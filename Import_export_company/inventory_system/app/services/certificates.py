"""Certificate documents: storage, validation and who may see what.

File rules
* Only PDF, PNG and JPEG, decided from the file's first bytes. The name and the type the
  client claims are ignored, so a renamed program or an HTML/SVG page is refused.
* Files are stored under a random name that the code generates. The uploaded file name is
  kept only as a label for downloads and never touches a file path.
* A SHA-256 of every file is recorded and checked each time the file is read, so a file that
  is damaged or swapped on disk is refused instead of being sent on.

Visibility rules (one place, used by the REST API and the MCP server)
* Callers without a key see public certificates only.
* A private, withdrawn or missing certificate all look the same to them: not found.
"""
import hashlib
import logging
import re
import uuid
from base64 import b64encode
from collections.abc import Collection
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import BinaryIO

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.enums import CertificateType, Visibility
from app.errors import Conflict, Invalid, NotFound, TooLarge, UnsupportedFile
from app.models import Certificate, Lot, Product, User
from app.schemas import CertificateFileInfo, CertificateForm, CertificateInfo, CertificateOut
from app.utils import utcnow

log = logging.getLogger("inventory.certificates")

CHUNK = 64 * 1024
ALL_STATUSES = ("valid", "expired", "withdrawn")
STORAGE_NAME_RE = re.compile(r"[0-9a-f]{32}\.(pdf|png|jpg)\Z")  # \Z, because $ also matches before a final newline

# (content type, file extension, the bytes every such file starts with)
FILE_TYPES = (
    ("application/pdf", "pdf", b"%PDF-"),
    ("image/png", "png", b"\x89PNG\r\n\x1a\n"),
    ("image/jpeg", "jpg", b"\xff\xd8\xff"),
)


@dataclass(frozen=True)
class StoredFile:
    storage_name: str
    content_type: str
    size_bytes: int
    sha256: str
    original_filename: str


# ------------------------------------------------------------------ files
def max_bytes() -> int:
    return get_settings().certificate_max_mb * 1024 * 1024


def _storage_dir() -> Path:
    path = get_settings().certificate_path
    path.mkdir(parents=True, exist_ok=True)
    return path


def path_for(storage_name: str) -> Path:
    # Checked on every use, so even a tampered database row cannot point outside the folder.
    if not STORAGE_NAME_RE.match(storage_name):  # match() anchors the start, \Z the end
        raise Invalid("Stored file name is not valid")
    return _storage_dir() / storage_name


def sniff(head: bytes) -> tuple[str, str] | None:
    for content_type, extension, magic in FILE_TYPES:
        if head.startswith(magic):
            return content_type, extension
    return None


def clean_filename(name: str | None, extension: str) -> str:
    """A safe label for downloads. Never used as a path."""
    base = re.split(r"[\\/]", name or "")[-1]
    base = re.sub(r"[\x00-\x1f\x7f]", "", base).strip().strip(".")
    return (base or f"certificate.{extension}")[:200]


def store_upload(source: BinaryIO, original_filename: str | None) -> StoredFile:
    """Copies an upload into storage, enforcing the type and size rules while it streams."""
    limit = max_bytes()
    head = source.read(CHUNK)
    if not head:
        raise Invalid("The uploaded file is empty")
    detected = sniff(head)
    if detected is None:
        raise UnsupportedFile("Only PDF, PNG and JPEG files are accepted")
    content_type, extension = detected

    storage_name = f"{uuid.uuid4().hex}.{extension}"
    final_path = path_for(storage_name)
    partial_path = final_path.with_name(f".{storage_name}.part")
    digest = hashlib.sha256()
    size = 0
    try:
        with partial_path.open("wb") as out:
            chunk = head
            while chunk:
                size += len(chunk)
                if size > limit:
                    raise TooLarge(f"The file is larger than the {get_settings().certificate_max_mb} MB limit")
                digest.update(chunk)
                out.write(chunk)
                chunk = source.read(CHUNK)
        partial_path.replace(final_path)
    except BaseException:
        partial_path.unlink(missing_ok=True)
        raise
    return StoredFile(storage_name, content_type, size, digest.hexdigest(),
                      clean_filename(original_filename, extension))


def delete_file(storage_name: str) -> None:
    try:
        path_for(storage_name).unlink(missing_ok=True)
    except OSError:
        log.exception("could not delete certificate file %s", storage_name)


def read_verified(certificate: Certificate) -> bytes:
    """The file's bytes, after checking they are the bytes that were uploaded."""
    path = path_for(certificate.storage_name)
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        log.error("certificate %s: file %s is missing from storage", certificate.id, certificate.storage_name)
        raise NotFound("The certificate file is missing from storage") from None
    if len(data) != certificate.size_bytes or hashlib.sha256(data).hexdigest() != certificate.sha256:
        log.error("certificate %s: file %s failed its integrity check", certificate.id, certificate.storage_name)
        raise Conflict("The certificate file failed its integrity check and was not sent")
    return data


def read_base64(certificate: Certificate) -> str:
    return b64encode(read_verified(certificate)).decode("ascii")


# ------------------------------------------------------------------ queries
def _status_clause(statuses: Collection[str]):
    today = datetime.now(UTC).date()
    active = Certificate.is_active.is_(True)
    clauses = {
        "valid": active & (Certificate.expiry_date.is_(None) | (Certificate.expiry_date >= today)),
        "expired": active & Certificate.expiry_date.is_not(None) & (Certificate.expiry_date < today),
        "withdrawn": Certificate.is_active.is_(False),
    }
    return or_(*(clauses[s] for s in statuses))


def list_certificates(
    db: Session,
    *,
    include_private: bool,
    statuses: Collection[str] = ALL_STATUSES,
    certificate_type: CertificateType | None = None,
    product_id: int | None = None,
    lot_id: int | None = None,
    visibility: Visibility | None = None,
    sku: str | None = None,
    lot_number: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> list[Certificate]:
    """Certificates the caller may see.

    `include_private=False` always adds `visibility = public` here. Nothing the caller passes
    can widen it.

    `sku` finds the certificates that apply to a product: company-wide ones, the product's own,
    and those for any of its lots. With `lot_number` too, only the lots' own are narrowed down
    to that lot. For callers without a key an unknown SKU just gives an empty list, so the
    answer never reveals which products exist.
    """
    stmt = (
        select(Certificate)
        .where(_status_clause(statuses))
        .order_by(Certificate.certificate_type, Certificate.title, Certificate.id)
        .limit(limit)
        .offset(offset)
    )
    if not include_private:
        stmt = stmt.where(Certificate.visibility == Visibility.public)
    if visibility is not None:
        stmt = stmt.where(Certificate.visibility == visibility)
    if certificate_type is not None:
        stmt = stmt.where(Certificate.certificate_type == certificate_type)
    if product_id is not None:
        stmt = stmt.where(Certificate.product_id == product_id)
    if lot_id is not None:
        stmt = stmt.where(Certificate.lot_id == lot_id)

    if sku:
        product = db.scalar(select(Product).where(Product.sku == sku.strip().upper()))
        if product is None:
            if include_private:
                raise NotFound(f"No product with SKU '{sku.strip().upper()}'")
            return []
        company_wide = Certificate.product_id.is_(None) & Certificate.lot_id.is_(None)
        if lot_number:
            lot = db.scalar(select(Lot).where(Lot.product_id == product.id, Lot.lot_number == lot_number))
            if lot is None:
                if include_private:
                    raise NotFound(f"No lot '{lot_number}' for product {product.sku}")
                return []
            product_level = (Certificate.product_id == product.id) & Certificate.lot_id.is_(None)
            stmt = stmt.where(company_wide | product_level | (Certificate.lot_id == lot.id))
        else:
            stmt = stmt.where(company_wide | (Certificate.product_id == product.id))
    return list(db.scalars(stmt))


def get_certificate(db: Session, certificate_id: int, *, include_private: bool,
                    statuses: Collection[str] = ALL_STATUSES) -> Certificate:
    certificate = db.get(Certificate, certificate_id)
    hidden = (
        certificate is None
        or (not include_private and certificate.visibility != Visibility.public)
        or certificate.status not in statuses
    )
    if hidden:
        raise NotFound("Certificate not found")
    return certificate


# ------------------------------------------------------------------ writes
def create_certificate(db: Session, user: User, form: CertificateForm, source: BinaryIO,
                       original_filename: str | None) -> Certificate:
    product_id, lot_id = form.product_id, form.lot_id
    if lot_id is not None:
        lot = db.get(Lot, lot_id)
        if lot is None:
            raise NotFound("Lot not found")
        if product_id is not None and product_id != lot.product_id:
            raise Invalid("That lot does not belong to that product")
        product_id = lot.product_id
    elif product_id is not None and db.get(Product, product_id) is None:
        raise NotFound("Product not found")

    stored = store_upload(source, original_filename)  # checks type and size; may raise
    certificate = Certificate(
        title=form.title, certificate_type=form.certificate_type,
        certificate_number=form.certificate_number, issuer=form.issuer,
        issue_date=form.issue_date, expiry_date=form.expiry_date,
        product_id=product_id, lot_id=lot_id, visibility=form.visibility, notes=form.notes,
        original_filename=stored.original_filename, content_type=stored.content_type,
        size_bytes=stored.size_bytes, sha256=stored.sha256, storage_name=stored.storage_name,
        uploaded_by=user.id,
    )
    db.add(certificate)
    try:
        db.commit()
    except BaseException:
        db.rollback()
        delete_file(stored.storage_name)  # do not leave a file that nothing points to
        raise
    return certificate


def update_certificate(db: Session, certificate: Certificate, changes: dict) -> Certificate:
    issue = changes.get("issue_date", certificate.issue_date)
    expiry = changes.get("expiry_date", certificate.expiry_date)
    if issue and expiry and expiry < issue:
        raise Invalid("expiry_date cannot be before issue_date")
    for field, value in changes.items():
        setattr(certificate, field, value)
    certificate.updated_at = utcnow()
    db.commit()
    return certificate


def remove_certificate(db: Session, certificate: Certificate) -> None:
    storage_name = certificate.storage_name
    db.delete(certificate)
    db.commit()
    delete_file(storage_name)


# ------------------------------------------------------------------ views
def _file_info(certificate: Certificate) -> CertificateFileInfo:
    return CertificateFileInfo(filename=certificate.original_filename, content_type=certificate.content_type,
                               size_bytes=certificate.size_bytes, sha256=certificate.sha256)


def to_out(certificate: Certificate) -> CertificateOut:
    return CertificateOut(
        id=certificate.id, title=certificate.title, certificate_type=certificate.certificate_type,
        certificate_number=certificate.certificate_number, issuer=certificate.issuer,
        issue_date=certificate.issue_date, expiry_date=certificate.expiry_date,
        product_id=certificate.product_id, lot_id=certificate.lot_id,
        visibility=certificate.visibility, is_active=certificate.is_active, status=certificate.status,
        notes=certificate.notes, file=_file_info(certificate), uploaded_by=certificate.uploaded_by,
        created_at=certificate.created_at, updated_at=certificate.updated_at,
    )


def to_info(certificate: Certificate) -> CertificateInfo:
    """The application-facing view. Only call this for certificates that are not withdrawn."""
    today = datetime.now(UTC).date()
    expiry = certificate.expiry_date
    if certificate.lot_id is not None:
        scope = "lot"
    elif certificate.product_id is not None:
        scope = "product"
    else:
        scope = "company"
    return CertificateInfo(
        id=certificate.id, title=certificate.title, certificate_type=certificate.certificate_type,
        certificate_number=certificate.certificate_number, issuer=certificate.issuer,
        issue_date=certificate.issue_date, expiry_date=expiry,
        days_until_expiry=None if expiry is None else (expiry - today).days,
        status="expired" if certificate.status == "expired" else "valid",
        scope=scope,
        product_sku=certificate.product.sku if certificate.product else None,
        product_name=certificate.product.name if certificate.product else None,
        lot_number=certificate.lot.lot_number if certificate.lot else None,
        visibility=certificate.visibility, file=_file_info(certificate),
    )
