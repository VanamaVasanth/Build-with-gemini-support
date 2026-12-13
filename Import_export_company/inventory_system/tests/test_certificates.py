"""Certificate uploads over the REST API: who can upload, what is accepted, and how files are stored."""
import hashlib
from datetime import date, timedelta

import pytest
from sqlalchemy.orm import Session

from app.database import SessionLocal
from app.errors import Invalid
from app.models import Certificate
from app.services import certificates as service
from tests.conftest import CERT_DIR, JPEG_BYTES, PDF_BYTES, PNG_BYTES


def files_on_disk():
    return sorted(p.name for p in CERT_DIR.iterdir())


# ---------------------------------------------------------------- uploading
def test_manager_uploads_a_pdf(client, h, make):
    cert = make.certificate(certificate_number="IS-2025-77", issuer="Bureau Veritas",
                            issue_date="2025-01-10", expiry_date="2099-01-09")
    assert cert["visibility"] == "private"          # private unless said otherwise
    assert cert["status"] == "valid" and cert["is_active"] is True
    assert cert["product_id"] is None and cert["lot_id"] is None
    assert cert["certificate_number"] == "IS-2025-77" and cert["issuer"] == "Bureau Veritas"
    file = cert["file"]
    assert file["content_type"] == "application/pdf" and file["size_bytes"] == len(PDF_BYTES)
    assert file["sha256"] == hashlib.sha256(PDF_BYTES).hexdigest()
    assert file["filename"] == "certificate.pdf"
    assert "storage_name" not in str(cert)           # the on-disk name is never exposed


def test_each_file_type_is_accepted_and_stored_under_a_random_name(client, h, make):
    pdf = make.certificate(content=PDF_BYTES, filename="a.pdf")
    png = make.certificate(content=PNG_BYTES, filename="b.png", content_type="image/png")
    jpg = make.certificate(content=JPEG_BYTES, filename="c.jpg", content_type="image/jpeg")
    assert [c["file"]["content_type"] for c in (pdf, png, jpg)] == ["application/pdf", "image/png", "image/jpeg"]
    names = files_on_disk()
    assert len(names) == 3 and len(set(names)) == 3
    assert sorted(n.rsplit(".", 1)[1] for n in names) == ["jpg", "pdf", "png"]
    assert not {"a.pdf", "b.png", "c.jpg"} & set(names)
    with SessionLocal() as db:
        for row in db.query(Certificate):
            assert service.STORAGE_NAME_RE.match(row.storage_name)


def test_only_managers_and_admins_can_upload(client, h, make):
    make.certificate(who="staff", expect=403)
    make.certificate(who="manager")
    make.certificate(who="admin")
    r = client.post("/certificates", data={"title": "x", "certificate_type": "other"},
                    files={"file": ("a.pdf", PDF_BYTES, "application/pdf")})
    assert r.status_code == 401
    assert len(files_on_disk()) == 2  # the refused uploads left nothing behind


@pytest.mark.parametrize("label,content,claimed_type,filename", [
    ("html page named .pdf", b"<html><script>alert(1)</script></html>", "application/pdf", "evil.pdf"),
    ("SVG image", b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml", "x.svg"),
    ("Windows program", b"MZ\x90\x00\x03\x00\x00\x00" + b"\x00" * 64, "application/pdf", "invoice.pdf"),
    ("zip archive", b"PK\x03\x04" + b"\x00" * 40, "application/pdf", "c.pdf"),
    ("plain text", b"just some words", "application/pdf", "c.pdf"),
    ("GIF image", b"GIF89a" + b"\x00" * 20, "image/gif", "c.gif"),
    ("PDF marker not at the start", b"junk%PDF-1.4", "application/pdf", "c.pdf"),
])
def test_files_that_are_not_pdf_png_or_jpeg_are_refused(client, h, make, label, content, claimed_type, filename):
    make.certificate(content=content, content_type=claimed_type, filename=filename, expect=415)
    assert files_on_disk() == [] and client.get("/certificates", headers=h["staff"]).json() == []


def test_type_comes_from_the_content_not_from_what_the_client_claims(client, h, make):
    cert = make.certificate(content=PDF_BYTES, filename="renamed.exe", content_type="text/html")
    assert cert["file"]["content_type"] == "application/pdf"
    assert files_on_disk()[0].endswith(".pdf")


def test_empty_file_is_refused(client, h, make):
    make.certificate(content=b"", expect=422)
    assert files_on_disk() == []


def test_size_limit_is_enforced_and_leaves_no_partial_file(client, h, make, monkeypatch):
    monkeypatch.setattr(service, "max_bytes", lambda: 2048)
    make.certificate(content=PDF_BYTES + b"x" * 1000)  # still under the limit
    make.certificate(content=PDF_BYTES + b"x" * 3000, expect=413)
    assert len(files_on_disk()) == 1                    # no half-written file from the refused upload
    assert not any(n.endswith(".part") for n in files_on_disk())
    # A very large upload is turned away from its announced size, before the body is read.
    make.certificate(content=PDF_BYTES + b"x" * 400_000, expect=413)
    assert len(files_on_disk()) == 1


def test_unsafe_file_names_never_reach_the_file_system(client, h, make):
    for name in ("../../../etc/passwd.pdf", "..\\..\\windows\\evil.pdf", "C:\\temp\\x.pdf",
                 'q"uote\r\nX-Injected: 1.pdf', "\x00null.pdf", "..."):
        cert = make.certificate(filename=name)
        label = cert["file"]["filename"]
        assert "/" not in label and "\\" not in label and "\r" not in label and "\n" not in label and "\x00" not in label
        assert label                                    # something usable is always kept as the label
    assert all(service.STORAGE_NAME_RE.match(n) for n in files_on_disk())
    assert len(files_on_disk()) == 6
    assert not (CERT_DIR.parent / "etc").exists()
    # A part with no file name is a plain form field, not a file, so it is refused outright.
    make.certificate(filename="", expect=422)
    assert len(files_on_disk()) == 6


def test_a_failed_save_does_not_leave_an_orphan_file(client, h, make, monkeypatch):
    def boom(self, *a, **k):
        raise RuntimeError("database went away")

    monkeypatch.setattr(Session, "commit", boom)
    with pytest.raises(RuntimeError):
        make.certificate()
    monkeypatch.undo()
    assert files_on_disk() == []


# ---------------------------------------------------------------- scope
def test_company_product_and_lot_scope(client, h, make):
    product, wh = make.product(), make.warehouse()
    lot = make.lot(product["id"])
    company = make.certificate(title="Company")
    for_product = make.certificate(title="Product", product_id=product["id"])
    for_lot = make.certificate(title="Lot", lot_id=lot["id"])
    assert (company["product_id"], company["lot_id"]) == (None, None)
    assert (for_product["product_id"], for_product["lot_id"]) == (product["id"], None)
    assert (for_lot["product_id"], for_lot["lot_id"]) == (product["id"], lot["id"])  # product filled in from the lot


def test_scope_is_validated_before_anything_is_stored(client, h, make):
    a, b = make.product("AAA-1", "A"), make.product("BBB-1", "B")
    lot_of_a = make.lot(a["id"])
    make.certificate(lot_id=lot_of_a["id"], product_id=b["id"], expect=422)   # lot belongs to another product
    make.certificate(product_id=9999, expect=404)
    make.certificate(lot_id=9999, expect=404)
    assert files_on_disk() == []
    ok = make.certificate(lot_id=lot_of_a["id"], product_id=a["id"])           # matching pair is fine
    assert ok["product_id"] == a["id"]


def test_blank_optional_form_fields_are_treated_as_empty(client, h, make):
    cert = make.certificate(product_id="", lot_id="", issue_date="", expiry_date="")
    assert cert["product_id"] is None and cert["issue_date"] is None and cert["expiry_date"] is None


@pytest.mark.parametrize("bad", [
    {"title": ""}, {"certificate_type": "not-a-type"}, {"visibility": "everyone"},
    {"issue_date": "2025-06-01", "expiry_date": "2025-01-01"}, {"issue_date": "not-a-date"},
    {"storage_name": "x.pdf"}, {"sha256": "abc"}, {"is_active": "false"},
])
def test_invalid_form_values_are_rejected(client, h, make, bad):
    make.certificate(expect=422, **bad)
    assert files_on_disk() == []


# ---------------------------------------------------------------- reading and downloading
def test_staff_can_list_read_and_download(client, h, make):
    cert = make.certificate(visibility="private")
    assert [c["id"] for c in client.get("/certificates", headers=h["staff"]).json()] == [cert["id"]]
    assert client.get(f"/certificates/{cert['id']}", headers=h["staff"]).json()["notes"] == ""
    r = client.get(f"/certificates/{cert['id']}/file", headers=h["staff"])
    assert r.status_code == 200 and r.content == PDF_BYTES
    assert r.headers["content-type"] == "application/pdf"
    assert r.headers["content-disposition"].startswith("attachment")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "no-store" in r.headers["cache-control"]


def test_downloads_and_lists_need_login(client, h, make):
    cert = make.certificate(visibility="public")
    assert client.get("/certificates").status_code == 401
    assert client.get(f"/certificates/{cert['id']}").status_code == 401
    assert client.get(f"/certificates/{cert['id']}/file").status_code == 401  # even for a public certificate


def test_download_header_survives_hostile_file_names(client, h, make):
    cert = make.certificate(filename='a"b\r\nInjected: yes.pdf')
    r = client.get(f"/certificates/{cert['id']}/file", headers=h["staff"])
    assert r.status_code == 200 and "injected" not in {k.lower() for k in r.headers}


def test_a_damaged_file_is_not_sent(client, h, make):
    cert = make.certificate()
    path = CERT_DIR / files_on_disk()[0]
    path.write_bytes(PDF_BYTES + b"tampered")
    r = client.get(f"/certificates/{cert['id']}/file", headers=h["staff"])
    assert r.status_code == 409 and "integrity" in r.json()["detail"]
    path.write_bytes(b"%PDF-" + b"X" * (len(PDF_BYTES) - 5))   # same size, different content
    assert client.get(f"/certificates/{cert['id']}/file", headers=h["staff"]).status_code == 409


def test_a_missing_file_is_reported_not_crashed(client, h, make):
    cert = make.certificate()
    (CERT_DIR / files_on_disk()[0]).unlink()
    assert client.get(f"/certificates/{cert['id']}/file", headers=h["staff"]).status_code == 404


def test_a_tampered_storage_name_cannot_escape_the_folder(client, h, make):
    cert = make.certificate()
    with SessionLocal() as db:
        row = db.get(Certificate, cert["id"])
        row.storage_name = "../../secrets.pdf"
        db.commit()
    assert client.get(f"/certificates/{cert['id']}/file", headers=h["staff"]).status_code == 422
    for bad in ("../x.pdf", "x/y.pdf", "x.pdf", "G" * 32 + ".pdf", "a" * 32 + ".exe", "a" * 32 + ".pdf\n"):
        with pytest.raises(Invalid):
            service.path_for(bad)


# ---------------------------------------------------------------- managing
def test_list_filters_and_status(client, h, make):
    today = date.today()
    valid = make.certificate(title="Valid", certificate_type="organic", visibility="public",
                             expiry_date=today + timedelta(days=30))
    expired = make.certificate(title="Expired", certificate_type="halal",
                               expiry_date=today - timedelta(days=1))
    on_the_day = make.certificate(title="Last day", expiry_date=today)
    never = make.certificate(title="No expiry")
    withdrawn = make.certificate(title="Withdrawn")
    client.patch(f"/certificates/{withdrawn['id']}", headers=h["manager"], json={"is_active": False})

    def ids(**params):
        return {c["id"] for c in client.get("/certificates", headers=h["staff"], params=params).json()}

    assert ids() == {valid["id"], expired["id"], on_the_day["id"], never["id"], withdrawn["id"]}
    assert ids(status="valid") == {valid["id"], on_the_day["id"], never["id"]}   # valid through the expiry date
    assert ids(status="expired") == {expired["id"]}
    assert ids(status="withdrawn") == {withdrawn["id"]}
    assert ids(certificate_type="organic") == {valid["id"]}
    assert ids(visibility="public") == {valid["id"]}
    assert ids(visibility="private") == ids() - {valid["id"]}
    assert len(client.get("/certificates", headers=h["staff"], params={"limit": 2}).json()) == 2
    assert client.get("/certificates", headers=h["staff"], params={"status": "nonsense"}).status_code == 422


def test_manager_can_edit_publish_and_withdraw(client, h, make):
    cert = make.certificate()
    url = f"/certificates/{cert['id']}"
    r = client.patch(url, headers=h["manager"], json={"visibility": "public", "issuer": "SGS", "notes": "renewal due"})
    assert r.status_code == 200 and r.json()["visibility"] == "public" and r.json()["issuer"] == "SGS"
    assert r.json()["updated_at"] >= cert["updated_at"]
    assert client.patch(url, headers=h["manager"], json={"is_active": False}).json()["status"] == "withdrawn"
    assert client.patch(url, headers=h["manager"], json={"is_active": True}).json()["status"] == "valid"
    cleared = client.patch(url, headers=h["manager"], json={"expiry_date": None})
    assert cleared.status_code == 200 and cleared.json()["expiry_date"] is None


def test_edits_are_validated_and_limited(client, h, make):
    cert = make.certificate(issue_date="2025-01-01", expiry_date="2026-01-01")
    url = f"/certificates/{cert['id']}"
    assert client.patch(url, headers=h["staff"], json={"title": "x"}).status_code == 403
    assert client.patch(url, headers=h["manager"], json={"title": None}).status_code == 422
    assert client.patch(url, headers=h["manager"], json={"expiry_date": "2024-01-01"}).status_code == 422
    for forbidden in ({"sha256": "0" * 64}, {"storage_name": "x.pdf"}, {"product_id": 1}, {"certificate_type": "other"}):
        assert client.patch(url, headers=h["manager"], json=forbidden).status_code == 422
    assert client.patch("/certificates/9999", headers=h["manager"], json={"title": "x"}).status_code == 404


def test_delete_removes_the_record_and_the_file(client, h, make):
    keep, drop = make.certificate(title="keep"), make.certificate(title="drop")
    assert len(files_on_disk()) == 2
    assert client.delete(f"/certificates/{drop['id']}", headers=h["staff"]).status_code == 403
    assert client.delete(f"/certificates/{drop['id']}", headers=h["manager"]).status_code == 204
    assert len(files_on_disk()) == 1
    assert client.get(f"/certificates/{drop['id']}", headers=h["staff"]).status_code == 404
    assert client.get(f"/certificates/{keep['id']}", headers=h["staff"]).status_code == 200
    assert client.delete(f"/certificates/{drop['id']}", headers=h["manager"]).status_code == 404
