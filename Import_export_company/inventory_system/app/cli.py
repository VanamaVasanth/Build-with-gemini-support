"""Command-line setup tasks.

    python -m app.cli create-user --username asha --role admin
    python -m app.cli seed-catalogue
    python -m app.cli create-api-key --name sales-app
    python -m app.cli list-api-keys
    python -m app.cli revoke-api-key --id 1
"""
import argparse
import getpass
import sys

from sqlalchemy import select

from app import models
from app.database import Base, SessionLocal, engine
from app.enums import Role
from app.errors import InventoryError
from app.seed_data import PRODUCTS


def create_user(args: argparse.Namespace) -> int:
    password = getpass.getpass("Password: ")
    if password != getpass.getpass("Repeat password: "):
        print("Passwords do not match.", file=sys.stderr)
        return 1
    from app.services.users import create_user as create

    with SessionLocal() as db:
        user = create(db, username=args.username, password=password, role=Role(args.role),
                      full_name=args.full_name)
    print(f"Created {user.role} '{user.username}'.")
    return 0


def seed_catalogue(_: argparse.Namespace) -> int:
    added = 0
    with SessionLocal() as db:
        existing = set(db.scalars(select(models.Product.sku)))
        for sku, name, category, unit in PRODUCTS:
            if sku not in existing:
                db.add(models.Product(sku=sku, name=name, category=category, unit=unit))
                added += 1
        db.commit()
    print(f"Added {added} products ({len(PRODUCTS) - added} already existed).")
    return 0


def create_api_key(args: argparse.Namespace) -> int:
    from app.services import api_keys

    with SessionLocal() as db:
        record, raw_key = api_keys.create_api_key(db, name=args.name, expires_in_days=args.days)
    expiry = record.expires_at.date().isoformat() if record.expires_at else "never"
    print(f"Created API key #{record.id} for '{record.name}' (expires: {expiry}).\n")
    print(f"    {raw_key}\n")
    print("Copy it now. It is shown only once and cannot be recovered.")
    print("Keep it secret: only in your application's server-side configuration, never in")
    print("browser or mobile code, chat messages or source control.")
    return 0


def list_api_keys(_: argparse.Namespace) -> int:
    from app.services import api_keys

    with SessionLocal() as db:
        records = api_keys.list_api_keys(db)
        if not records:
            print("No API keys yet. Create one with: python -m app.cli create-api-key --name my-app")
            return 0
        print(f"{'ID':>3}  {'NAME':<24} {'KEY STARTS WITH':<14} {'STATUS':<8} {'EXPIRES':<10}  CREATED")
        for r in records:
            expires = r.expires_at.date().isoformat() if r.expires_at else "never"
            print(f"{r.id:>3}  {r.name:<24} {r.key_prefix:<14} {api_keys.key_status(r):<8} "
                  f"{expires:<10}  {r.created_at.date().isoformat()}")
    return 0


def revoke_api_key(args: argparse.Namespace) -> int:
    from app.services import api_keys

    with SessionLocal() as db:
        record = api_keys.revoke_api_key(db, args.id)
    print(f"Revoked API key #{record.id} ('{record.name}'). It stops working immediately.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="python -m app.cli")
    sub = parser.add_subparsers(dest="command", required=True)

    p_user = sub.add_parser("create-user", help="Create a user (asks for the password)")
    p_user.add_argument("--username", required=True)
    p_user.add_argument("--full-name", default="")
    p_user.add_argument("--role", choices=[r.value for r in Role], default=Role.admin.value)
    p_user.set_defaults(func=create_user)

    p_seed = sub.add_parser("seed-catalogue", help="Add the website's 17 products")
    p_seed.set_defaults(func=seed_catalogue)

    p_key = sub.add_parser("create-api-key", help="Create a private key for an application that reads inventory over MCP")
    p_key.add_argument("--name", required=True, help="Which application this key is for")
    p_key.add_argument("--days", type=int, default=None, help="Expire after this many days (default: never)")
    p_key.set_defaults(func=create_api_key)

    p_keys = sub.add_parser("list-api-keys", help="List API keys (never shows the keys themselves)")
    p_keys.set_defaults(func=list_api_keys)

    p_revoke = sub.add_parser("revoke-api-key", help="Stop an API key from working")
    p_revoke.add_argument("--id", type=int, required=True)
    p_revoke.set_defaults(func=revoke_api_key)

    args = parser.parse_args()
    Base.metadata.create_all(bind=engine)
    try:
        return args.func(args)
    except InventoryError as exc:
        print(f"Error: {exc.detail}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
