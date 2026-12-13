"""Certificate uploads and management. Applications read these through the MCP server."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Form, Query, Request, UploadFile
from fastapi.responses import FileResponse

from app.deps import DB, ManagerUser, StaffUser, get_or_404
from app.enums import CertificateType, Visibility
from app.errors import TooLarge
from app.models import Certificate
from app.schemas import CertificateForm, CertificateOut, CertificateUpdate
from app.services import certificates as service

router = APIRouter(prefix="/certificates", tags=["Certificates"])


class CertificateUpload(CertificateForm):
    """The form fields plus the file. Declaring the file here keeps unknown fields rejected."""

    file: UploadFile

# Room for the form fields and multipart framing around the file itself.
_FORM_OVERHEAD = 256 * 1024


def reject_oversized_upload(request: Request) -> None:
    """Refuses an upload that announces itself as too big, before it is read from the connection.
    The size is enforced again while the file streams in, because this header can be missing or wrong."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > service.max_bytes() + _FORM_OVERHEAD:
        raise TooLarge("The upload is larger than the allowed size")


@router.post("", response_model=CertificateOut, status_code=201,
             dependencies=[Depends(reject_oversized_upload)],
             summary="Upload a certificate (managers and admins)")
def upload_certificate(form: Annotated[CertificateUpload, Form()], db: DB, user: ManagerUser):
    """Send as `multipart/form-data` with the PDF, PNG or JPEG in `file`.

    New certificates are **private**. Set `visibility` to `public` for ones any application may read.
    """
    certificate = service.create_certificate(db, user, form, form.file.file, form.file.filename)
    return service.to_out(certificate)


@router.get("", response_model=list[CertificateOut], summary="List certificates")
def list_certificates(
    db: DB,
    _: StaffUser,
    certificate_type: CertificateType | None = None,
    product_id: int | None = None,
    lot_id: int | None = None,
    visibility: Visibility | None = None,
    status: Literal["valid", "expired", "withdrawn"] | None = Query(None, description="Leave out for all"),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
):
    certificates = service.list_certificates(
        db, include_private=True, statuses=(status,) if status else service.ALL_STATUSES,
        certificate_type=certificate_type, product_id=product_id, lot_id=lot_id,
        visibility=visibility, limit=limit, offset=offset,
    )
    return [service.to_out(c) for c in certificates]


@router.get("/{certificate_id}", response_model=CertificateOut)
def get_certificate(certificate_id: int, db: DB, _: StaffUser):
    return service.to_out(get_or_404(db, Certificate, certificate_id, "Certificate"))


@router.get("/{certificate_id}/file", summary="Download the certificate file")
def download_certificate(certificate_id: int, db: DB, _: StaffUser):
    certificate = get_or_404(db, Certificate, certificate_id, "Certificate")
    service.read_verified(certificate)  # refuses a damaged or swapped file before anything is sent
    return FileResponse(
        service.path_for(certificate.storage_name),
        media_type=certificate.content_type,  # the type found by inspecting the file, not what the client claimed
        filename=certificate.original_filename,
        content_disposition_type="attachment",
        headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"},
    )


@router.patch("/{certificate_id}", response_model=CertificateOut,
              summary="Edit details, change visibility, or withdraw (managers and admins)")
def update_certificate(certificate_id: int, body: CertificateUpdate, db: DB, _: ManagerUser):
    certificate = get_or_404(db, Certificate, certificate_id, "Certificate")
    service.update_certificate(db, certificate, body.model_dump(exclude_unset=True))
    return service.to_out(certificate)


@router.delete("/{certificate_id}", status_code=204,
               summary="Delete a certificate and its file (managers and admins)")
def delete_certificate(certificate_id: int, db: DB, _: ManagerUser) -> None:
    service.remove_certificate(db, get_or_404(db, Certificate, certificate_id, "Certificate"))
