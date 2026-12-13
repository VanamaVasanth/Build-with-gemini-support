from datetime import UTC, datetime, timedelta

import jwt

from app.config import get_settings
from app.database import SessionLocal
from app.models import User
from tests.conftest import PASSWORD


def login(client, username, password=PASSWORD):
    return client.post("/auth/token", data={"username": username, "password": password})


def test_login_returns_working_token(client, users):
    r = login(client, "manager")
    assert r.status_code == 200
    token = r.json()["access_token"]
    me = client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 200
    assert me.json()["username"] == "manager"
    assert "hashed_password" not in me.json()


def test_username_is_case_insensitive(client, users):
    assert login(client, "  Manager ").status_code == 200


def test_wrong_password_and_unknown_user_look_identical(client, users):
    wrong = login(client, "manager", "not-the-password")
    unknown = login(client, "nobody")
    assert wrong.status_code == unknown.status_code == 401
    assert wrong.json() == unknown.json()


def test_protected_endpoints_need_a_valid_token(client, users):
    assert client.get("/products").status_code == 401
    assert client.get("/products", headers={"Authorization": "Bearer garbage"}).status_code == 401


def test_expired_token_rejected(client, users):
    past = datetime.now(UTC) - timedelta(minutes=5)
    token = jwt.encode({"sub": str(users["admin"].id), "exp": past},
                       get_settings().secret_key, algorithm="HS256")
    assert client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_token_signed_with_other_key_rejected(client, users):
    future = datetime.now(UTC) + timedelta(minutes=5)
    token = jwt.encode({"sub": str(users["admin"].id), "exp": future},
                       "some-other-key-some-other-key-some-other", algorithm="HS256")
    assert client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_unsigned_token_rejected(client, users):
    future = datetime.now(UTC) + timedelta(minutes=5)
    token = jwt.encode({"sub": str(users["admin"].id), "exp": future}, key=None, algorithm="none")
    assert client.get("/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_deactivated_user_loses_access_immediately(client, users, h):
    assert client.get("/auth/me", headers=h["staff"]).status_code == 200
    r = client.patch(f"/users/{users['staff'].id}", headers=h["admin"], json={"is_active": False})
    assert r.status_code == 200
    assert client.get("/auth/me", headers=h["staff"]).status_code == 401  # same token as before
    assert login(client, "staff").status_code == 401


def test_role_change_takes_effect_on_existing_token(client, users, h):
    body = {"sku": "AB-1", "name": "x", "category": "c", "unit": "kg"}
    assert client.post("/products", headers=h["manager"], json=body).status_code == 201
    client.patch(f"/users/{users['manager'].id}", headers=h["admin"], json={"role": "staff"})
    body["sku"] = "AB-2"
    assert client.post("/products", headers=h["manager"], json=body).status_code == 403


def test_only_admin_manages_users(client, users, h):
    new = {"username": "NewPerson", "password": "a-long-enough-password", "role": "staff"}
    assert client.post("/users", headers=h["staff"], json=new).status_code == 403
    assert client.post("/users", headers=h["manager"], json=new).status_code == 403
    r = client.post("/users", headers=h["admin"], json=new)
    assert r.status_code == 201
    assert r.json()["username"] == "newperson"
    assert "password" not in r.json() and "hashed_password" not in r.json()
    assert login(client, "newperson", "a-long-enough-password").status_code == 200
    assert client.post("/users", headers=h["admin"], json=new).status_code == 409


def test_short_password_rejected(client, users, h):
    r = client.post("/users", headers=h["admin"],
                    json={"username": "someone", "password": "short", "role": "staff"})
    assert r.status_code == 422


def test_password_is_stored_hashed(client, users, h):
    client.post("/users", headers=h["admin"],
                json={"username": "hashed", "password": "a-long-enough-password"})
    with SessionLocal() as db:
        stored = db.query(User).filter_by(username="hashed").one().hashed_password
    assert "a-long-enough-password" not in stored
    assert stored.startswith("$argon2")


def test_admin_cannot_lock_themselves_out(client, users, h):
    me = users["admin"].id
    assert client.patch(f"/users/{me}", headers=h["admin"], json={"is_active": False}).status_code == 409
    assert client.patch(f"/users/{me}", headers=h["admin"], json={"role": "staff"}).status_code == 409


def test_change_password(client, users, h):
    bad = client.post("/auth/change-password", headers=h["staff"],
                      json={"current_password": "wrong-password", "new_password": "brand-new-password"})
    assert bad.status_code == 422
    ok = client.post("/auth/change-password", headers=h["staff"],
                     json={"current_password": PASSWORD, "new_password": "brand-new-password"})
    assert ok.status_code == 204
    assert login(client, "staff").status_code == 401
    assert login(client, "staff", "brand-new-password").status_code == 200
