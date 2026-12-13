import atexit
import os
import shutil
import tempfile
from pathlib import Path

# Must be set before the app is imported: tests run on a throw-away in-memory database
# and a throw-away folder for certificate files.
CERT_DIR = Path(tempfile.mkdtemp(prefix="meridian-test-certs-"))
atexit.register(shutil.rmtree, CERT_DIR, ignore_errors=True)
os.environ["DATABASE_URL"] = "sqlite://"
os.environ["SECRET_KEY"] = "test-secret-key-0123456789-0123456789"
os.environ["CERTIFICATE_DIR"] = str(CERT_DIR)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.database import Base, SessionLocal, engine  # noqa: E402
from app.enums import Role  # noqa: E402
from app.main import app  # noqa: E402
from app.models import User  # noqa: E402
from app.security import create_access_token, hash_password  # noqa: E402

# Smallest files that start with the right bytes for each accepted type.
PDF_BYTES = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00\x00\x00\rIHDR" + bytes(range(40))
JPEG_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00" + bytes(range(60)) + b"\xff\xd9"

PASSWORD = "correct-horse-battery"
_HASH = hash_password(PASSWORD)  # hashing is slow on purpose, so do it once


@pytest.fixture(autouse=True)
def _fresh_database():
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    for leftover in CERT_DIR.glob("*"):
        leftover.unlink()
    yield


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


@pytest.fixture
def users() -> dict[str, User]:
    """One user per role, with the username equal to the role name."""
    with SessionLocal() as db:
        rows = {r.value: User(username=r.value, hashed_password=_HASH, role=r) for r in Role}
        db.add_all(rows.values())
        db.commit()
        return rows


@pytest.fixture
def h(users) -> dict[str, dict[str, str]]:
    """Authorization headers by role: h["admin"], h["manager"], h["staff"]."""
    return {
        name: {"Authorization": f"Bearer {create_access_token(user.id)}"}
        for name, user in users.items()
    }


# ---- small helpers that create things through the real API ----
@pytest.fixture
def make(client, h):
    class Maker:
        def product(self, sku="RIC-BAS", name="Basmati rice", unit="metric_tons", **extra):
            r = client.post("/products", headers=h["manager"], json={
                "sku": sku, "name": name, "category": "Rice", "unit": unit, **extra})
            assert r.status_code == 201, r.text
            return r.json()

        def warehouse(self, code="WH-A", name="Warehouse A"):
            r = client.post("/warehouses", headers=h["manager"], json={"code": code, "name": name})
            assert r.status_code == 201, r.text
            return r.json()

        def lot(self, product_id, lot_number="L-001", **extra):
            r = client.post("/lots", headers=h["staff"], json={
                "product_id": product_id, "lot_number": lot_number, **extra})
            assert r.status_code == 201, r.text
            return r.json()

        def receive(self, lot_id, warehouse_id, quantity, who="staff"):
            r = client.post("/stock/receipts", headers=h[who], json={
                "lot_id": lot_id, "warehouse_id": warehouse_id, "quantity": quantity})
            assert r.status_code == 201, r.text
            return r.json()

        def certificate(self, who="manager", *, content=PDF_BYTES, filename="certificate.pdf",
                        content_type="application/pdf", expect=201, **fields):
            """Uploads a certificate through the real API. Returns the JSON response."""
            data = {"title": "ISO 22000", "certificate_type": "food_safety", **fields}
            data = {k: str(v) for k, v in data.items() if v is not None}
            r = client.post("/certificates", headers=h[who], data=data,
                            files={"file": (filename, content, content_type)})
            assert r.status_code == expect, r.text
            return r.json()

        def stocked(self, quantity="10"):
            """A product, warehouse and lot with `quantity` already received."""
            product, wh = self.product(), self.warehouse()
            lot = self.lot(product["id"])
            self.receive(lot["id"], wh["id"], quantity)
            return product, wh, lot

    return Maker()
