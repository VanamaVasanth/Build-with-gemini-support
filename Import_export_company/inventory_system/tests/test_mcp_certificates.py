"""Certificates through the MCP server.

Reuses the real-server fixtures from test_mcp.py. The rules that matter:
  * no key: public certificates only, and no way to learn that anything else exists
  * valid key: public and private certificates
  * withdrawn certificates are never shown; expired ones only when asked for
  * a file arrives intact, or not at all
"""
import base64
import hashlib
from datetime import date, timedelta

import pytest

from app.database import SessionLocal
from app.models import Certificate
from tests.conftest import CERT_DIR, JPEG_BYTES, PDF_BYTES, PNG_BYTES
from tests.test_mcp import (  # noqa: F401  (fixtures and helpers shared with the other MCP tests)
    key,
    list_tools,
    mcp_call,
    message,
    new_key,
    payload,
    server_url,
)


def titles(result):
    return sorted(c["title"] for c in payload(result))


@pytest.fixture
def library(make, client, h):
    """A spread of certificates: public, private, expired, withdrawn, and at each scope."""
    product = make.product("RIC-BAS", "Basmati rice")
    other = make.product("WHT-1", "Wheat")
    wh = make.warehouse()
    lot = make.lot(product["id"], "B-001")
    other_lot = make.lot(product["id"], "B-002")
    soon, past = date.today() + timedelta(days=20), date.today() - timedelta(days=5)
    c = {}
    c["iso"] = make.certificate(title="ISO 22000", certificate_type="food_safety", visibility="public",
                                issuer="SGS", certificate_number="F-100", expiry_date=soon,
                                notes="INTERNAL: renewal budget 4000")
    c["organic"] = make.certificate(title="Organic basmati", certificate_type="organic", visibility="public",
                                    product_id=product["id"])
    c["lot_public"] = make.certificate(title="Lab report B-001", certificate_type="inspection",
                                       visibility="public", lot_id=lot["id"], content=PNG_BYTES,
                                       content_type="image/png", filename="lab.png")
    c["lot_other"] = make.certificate(title="Lab report B-002", certificate_type="inspection",
                                      visibility="public", lot_id=other_lot["id"])
    c["private_lot"] = make.certificate(title="Private buyer inspection", certificate_type="inspection",
                                        visibility="private", lot_id=lot["id"], content=JPEG_BYTES,
                                        content_type="image/jpeg", filename="p.jpg")
    c["private_company"] = make.certificate(title="Export licence", certificate_type="license",
                                            visibility="private")
    c["expired"] = make.certificate(title="Old halal", certificate_type="halal", visibility="public",
                                    expiry_date=past)
    withdrawn = make.certificate(title="Withdrawn kosher", certificate_type="kosher", visibility="public")
    client.patch(f"/certificates/{withdrawn['id']}", headers=h["manager"], json={"is_active": False})
    c["withdrawn"] = withdrawn
    c["wheat"] = make.certificate(title="Wheat quality", certificate_type="quality_management",
                                  visibility="public", product_id=other["id"])
    return c


# ---------------------------------------------------------------- no key
def test_anonymous_sees_public_valid_certificates_only(mcp_call, library):
    assert titles(mcp_call("list_certificates")) == sorted([
        "ISO 22000", "Organic basmati", "Lab report B-001", "Lab report B-002", "Wheat quality"])


def test_anonymous_cannot_find_private_expired_or_withdrawn_by_any_route(mcp_call, library):
    hidden = [library["private_lot"], library["private_company"], library["withdrawn"]]
    for cert in hidden:
        result = mcp_call("get_certificate", {"certificate_id": cert["id"]})
        assert result.is_error, cert["title"]
        file_result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]})
        assert file_result.is_error
        assert not any(getattr(c, "resource", None) for c in file_result.content)  # no document attached
    everything = str([mcp_call("list_certificates", {"include_expired": True}).structured_content,
                      mcp_call("list_certificates", {"certificate_type": "license"}).structured_content])
    for secret in ("Export licence", "Private buyer inspection", "Withdrawn kosher"):
        assert secret not in everything


def test_private_missing_and_withdrawn_look_exactly_the_same(mcp_call, library):
    """Without a key, a caller cannot tell a private certificate from one that does not exist."""
    hidden_ids = (library["private_company"]["id"], library["private_lot"]["id"],
                  library["withdrawn"]["id"], 99999)
    for tool in ("get_certificate", "get_certificate_file"):
        # The SDK starts each error with the tool's name. After that, the wording must be identical.
        reasons = {message(mcp_call(tool, {"certificate_id": cid})).split(": ", 1)[1] for cid in hidden_ids}
        assert reasons == {"Certificate not found"}, reasons


def test_anonymous_cannot_learn_which_products_exist(mcp_call, library):
    """Asking about a real SKU with nothing public and an invented one must look the same."""
    make_nothing = mcp_call("list_certificates", {"sku": "NOPE-999"})
    # RIC-BAS exists; WHT-1 exists too but ask about a lot that does not exist for it.
    real_product_missing_lot = mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "NO-SUCH-LOT"})
    invented_lot = mcp_call("list_certificates", {"sku": "NOPE-999", "lot_number": "X"})
    for result in (make_nothing, real_product_missing_lot, invented_lot):
        assert not result.is_error and payload(result) == []


def test_anonymous_info_exposes_no_internal_fields(mcp_call, library):
    first = payload(mcp_call("list_certificates", {"certificate_type": "food_safety"}))[0]
    assert set(first) == {"id", "title", "certificate_type", "certificate_number", "issuer", "issue_date",
                          "expiry_date", "days_until_expiry", "status", "scope", "product_sku", "product_name",
                          "lot_number", "visibility", "file"}
    assert set(first["file"]) == {"filename", "content_type", "size_bytes", "sha256"}
    text = str(mcp_call("list_certificates").structured_content)
    assert "INTERNAL" not in text and "renewal budget" not in text   # notes stay internal
    assert "storage" not in text.lower() and "uploaded_by" not in text


# ---------------------------------------------------------------- with a key
def test_key_holder_sees_public_and_private(mcp_call, key, library):
    got = titles(mcp_call("list_certificates", key=key))
    assert got == sorted(["ISO 22000", "Organic basmati", "Lab report B-001", "Lab report B-002", "Wheat quality",
                          "Private buyer inspection", "Export licence"])
    assert "Withdrawn kosher" not in got and "Old halal" not in got


def test_key_holder_can_open_a_private_certificate(mcp_call, key, library):
    cert = library["private_company"]
    info = payload(mcp_call("get_certificate", {"certificate_id": cert["id"]}, key=key))
    assert info["title"] == "Export licence" and info["visibility"] == "private" and info["scope"] == "company"
    result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]}, key=key)
    assert not result.is_error and result.content[1].resource.blob


def test_withdrawn_stays_hidden_even_with_a_key(mcp_call, key, library):
    wid = library["withdrawn"]["id"]
    assert mcp_call("get_certificate", {"certificate_id": wid}, key=key).is_error
    assert mcp_call("get_certificate_file", {"certificate_id": wid}, key=key).is_error
    assert "Withdrawn kosher" not in str(mcp_call("list_certificates", {"include_expired": True}, key=key).structured_content)


def test_expired_certificates_are_hidden_unless_asked_for_and_are_labelled(mcp_call, library):
    assert "Old halal" not in titles(mcp_call("list_certificates"))
    with_expired = payload(mcp_call("list_certificates", {"include_expired": True}))
    old = next(c for c in with_expired if c["title"] == "Old halal")
    assert old["status"] == "expired" and old["days_until_expiry"] == -5
    iso = next(c for c in with_expired if c["title"] == "ISO 22000")
    assert iso["status"] == "valid" and iso["days_until_expiry"] == 20
    assert next(c for c in with_expired if c["title"] == "Organic basmati")["days_until_expiry"] is None
    # An expired certificate can still be fetched by id, clearly marked, so an app can explain why it is not valid.
    by_id = payload(mcp_call("get_certificate", {"certificate_id": library["expired"]["id"]}))
    assert by_id["status"] == "expired"


def test_certificate_valid_through_its_expiry_date(mcp_call, make):
    make.certificate(title="Ends today", visibility="public", expiry_date=date.today())
    found = payload(mcp_call("list_certificates"))
    assert [(c["title"], c["status"], c["days_until_expiry"]) for c in found] == [("Ends today", "valid", 0)]


def test_filter_by_type(mcp_call, library):
    assert titles(mcp_call("list_certificates", {"certificate_type": "inspection"})) == [
        "Lab report B-001", "Lab report B-002"]
    assert titles(mcp_call("list_certificates", {"certificate_type": "halal", "include_expired": True})) == ["Old halal"]
    assert mcp_call("list_certificates", {"certificate_type": "bogus"}).is_error


def test_limit_is_enforced(mcp_call, library):
    assert len(payload(mcp_call("list_certificates", {"limit": 2}))) == 2
    assert mcp_call("list_certificates", {"limit": 0}).is_error
    assert mcp_call("list_certificates", {"limit": 500}).is_error


# ---------------------------------------------------------------- scope filters
def test_sku_filter_returns_what_applies_to_the_product(mcp_call, library):
    # company-wide + the product's own + any of its lots' (public ones, no key)
    assert titles(mcp_call("list_certificates", {"sku": "ric-bas"})) == sorted([
        "ISO 22000", "Organic basmati", "Lab report B-001", "Lab report B-002"])
    assert titles(mcp_call("list_certificates", {"sku": "WHT-1"})) == ["ISO 22000", "Wheat quality"]


def test_sku_with_lot_number_narrows_to_that_lot(mcp_call, library):
    assert titles(mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "B-001"})) == sorted([
        "ISO 22000", "Organic basmati", "Lab report B-001"])
    assert titles(mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "B-002"})) == sorted([
        "ISO 22000", "Organic basmati", "Lab report B-002"])


def test_scope_and_product_details_are_reported(mcp_call, key, library):
    by_title = {c["title"]: c for c in payload(mcp_call("list_certificates", key=key))}
    assert by_title["ISO 22000"]["scope"] == "company" and by_title["ISO 22000"]["product_sku"] is None
    organic = by_title["Organic basmati"]
    assert (organic["scope"], organic["product_sku"], organic["product_name"], organic["lot_number"]) == (
        "product", "RIC-BAS", "Basmati rice", None)
    lot = by_title["Lab report B-001"]
    assert (lot["scope"], lot["product_sku"], lot["lot_number"]) == ("lot", "RIC-BAS", "B-001")


def test_keyed_callers_get_a_clear_error_for_an_unknown_sku_or_lot(mcp_call, key, library):
    assert "NOPE-999" in message(mcp_call("list_certificates", {"sku": "NOPE-999"}, key=key))
    assert mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "ZZZ"}, key=key).is_error


def test_key_unlocks_private_certificates_in_a_product_search(mcp_call, key, library):
    anon = titles(mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "B-001"}))
    keyed = titles(mcp_call("list_certificates", {"sku": "RIC-BAS", "lot_number": "B-001"}, key=key))
    assert "Private buyer inspection" not in anon and "Private buyer inspection" in keyed


# ---------------------------------------------------------------- the files themselves
@pytest.mark.parametrize("title,content,mime", [
    ("ISO 22000", PDF_BYTES, "application/pdf"),
    ("Lab report B-001", PNG_BYTES, "image/png"),
])
def test_file_arrives_intact_for_anonymous_callers_when_public(mcp_call, library, title, content, mime):
    cert = next(c for c in payload(mcp_call("list_certificates")) if c["title"] == title)
    result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]})
    assert not result.is_error
    document = result.content[1].resource
    assert document.mime_type == mime and document.uri == f"certificate://{cert['id']}"
    received = base64.b64decode(document.blob)
    assert received == content
    assert hashlib.sha256(received).hexdigest() == cert["file"]["sha256"]  # what the app can verify
    assert result.structured_content["file"]["sha256"] == cert["file"]["sha256"]
    assert cert["file"]["size_bytes"] == len(content)


def test_the_text_part_describes_the_file_without_repeating_it(mcp_call, library):
    cert = next(c for c in payload(mcp_call("list_certificates")) if c["title"] == "ISO 22000")
    result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]})
    text = result.content[0].text
    assert "ISO 22000" in text and cert["file"]["sha256"] in text
    assert base64.b64encode(PDF_BYTES).decode() not in text


def test_a_jpeg_private_file_with_a_key(mcp_call, key, library):
    result = mcp_call("get_certificate_file", {"certificate_id": library["private_lot"]["id"]}, key=key)
    assert result.content[1].resource.mime_type == "image/jpeg"
    assert base64.b64decode(result.content[1].resource.blob) == JPEG_BYTES


def test_a_damaged_file_is_not_sent_over_mcp(mcp_call, library):
    cert = library["iso"]
    with SessionLocal() as db:
        stored = CERT_DIR / db.get(Certificate, cert["id"]).storage_name
    stored.write_bytes(PDF_BYTES + b"-tampered")
    result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]})
    assert result.is_error and "integrity" in message(result)
    assert not any(getattr(c, "resource", None) for c in result.content)
    assert base64.b64encode(PDF_BYTES).decode() not in str(result)
    # the metadata is still readable, so the app can see the certificate exists
    assert not mcp_call("get_certificate", {"certificate_id": cert["id"]}).is_error


def test_a_missing_file_gives_a_clean_error(mcp_call, library):
    cert = library["iso"]
    with SessionLocal() as db:
        (CERT_DIR / db.get(Certificate, cert["id"]).storage_name).unlink()
    result = mcp_call("get_certificate_file", {"certificate_id": cert["id"]})
    assert result.is_error and "missing" in message(result)
    assert str(CERT_DIR) not in message(result)  # no server paths in errors


@pytest.mark.parametrize("bad_id", [0, -1, "abc", 1.5, None])
def test_bad_ids_are_rejected(mcp_call, library, bad_id):
    for tool in ("get_certificate", "get_certificate_file"):
        assert mcp_call(tool, {"certificate_id": bad_id}).is_error


def test_changes_made_in_the_rest_api_show_up_straight_away(mcp_call, client, h, make):
    cert = make.certificate(title="Draft", visibility="private")
    assert titles(mcp_call("list_certificates")) == []
    client.patch(f"/certificates/{cert['id']}", headers=h["manager"], json={"visibility": "public"})
    assert titles(mcp_call("list_certificates")) == ["Draft"]
    client.patch(f"/certificates/{cert['id']}", headers=h["manager"], json={"is_active": False})
    assert titles(mcp_call("list_certificates")) == []
    client.patch(f"/certificates/{cert['id']}", headers=h["manager"], json={"is_active": True, "visibility": "private"})
    assert titles(mcp_call("list_certificates")) == []
    client.delete(f"/certificates/{cert['id']}", headers=h["manager"])
    assert mcp_call("get_certificate", {"certificate_id": cert["id"]}).is_error
