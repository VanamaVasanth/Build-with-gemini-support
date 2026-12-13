"""Example: how an application connects to the inventory MCP server with its private key.

    set INVENTORY_MCP_URL=http://127.0.0.1:8001/mcp
    set INVENTORY_MCP_KEY=mtk_...            (from: python -m app.cli create-api-key --name sales-app)
    python examples/sales_app_client.py

Run it from the inventory_system folder, with the virtual environment active.
Leave INVENTORY_MCP_KEY unset to see what an application without a key can do.
"""
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path

import httpx2
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

URL = os.environ.get("INVENTORY_MCP_URL", "http://127.0.0.1:8001/mcp")
KEY = os.environ.get("INVENTORY_MCP_KEY", "")
DOWNLOAD_DIR = Path(os.environ.get("INVENTORY_DOWNLOAD_DIR", "downloaded_certificates"))


async def call(session: ClientSession, tool: str, arguments: dict | None = None):
    """Calls a tool and returns its data. Raises if the server reports an error."""
    result = await session.call_tool(tool, arguments or {})
    if result.is_error:
        raise RuntimeError(f"{tool}: {result.content[0].text}")
    data = result.structured_content
    # Tools that return a list come wrapped as {"result": [...]}.
    return data["result"] if isinstance(data, dict) and set(data) == {"result"} else data


async def download_certificate(session: ClientSession, certificate_id: int) -> Path:
    """Fetches a certificate document, checks it against its SHA-256 and saves it."""
    result = await session.call_tool("get_certificate_file", {"certificate_id": certificate_id})
    if result.is_error:
        raise RuntimeError(result.content[0].text)
    details = result.structured_content
    document = next(part.resource for part in result.content if getattr(part, "resource", None))
    data = base64.b64decode(document.blob)
    if hashlib.sha256(data).hexdigest() != details["file"]["sha256"]:
        raise RuntimeError("The document does not match its SHA-256, so it was not saved")
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    target = DOWNLOAD_DIR / f"{certificate_id}-{Path(details['file']['filename']).name}"
    target.write_bytes(data)
    return target


async def main() -> None:
    headers = {"Authorization": f"Bearer {KEY}"} if KEY else {}
    async with httpx2.AsyncClient(headers=headers, timeout=30) as http:
        async with streamable_http_client(URL, http_client=http) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()

                me = await call(session, "whoami")
                print("Access level:", me["access"], f"(key: {me['key_name']})" if me["key_name"] else "")

                # Certificates: public ones are visible without a key, private ones need the key.
                print("\nCertificates currently valid:")
                certificates = await call(session, "list_certificates")
                for c in certificates:
                    expiry = f"expires {c['expiry_date']}" if c["expiry_date"] else "no expiry date"
                    target = c["product_sku"] or "whole company"
                    print(f"  #{c['id']} {c['title']} [{c['certificate_type']}, {c['visibility']}] "
                          f"{target}, {expiry}")
                if certificates:
                    saved = await download_certificate(session, certificates[0]["id"])
                    print(f"  saved '{certificates[0]['title']}' to {saved} (SHA-256 verified)")

                if me["access"] != "inventory_read":
                    print("\nNo API key, so inventory tools are not available. Public cookbook:")
                    for e in await call(session, "search_public_cookbook"):
                        print(f"  - {e['title']}  [{e['category']}]")
                    return

                # Sourcing: what are we running short of? Look for sellers of these.
                print("\nBelow reorder level (find sellers):")
                for p in await call(session, "get_low_stock"):
                    print(f"  {p['sku']:<9} {p['name']:<28} have {p['total_quantity']} {p['unit']}, "
                          f"reorder at {p['reorder_level']}")

                # Selling: what is close to expiry? Look for buyers for these.
                print("\nExpiring within 60 days (find buyers):")
                for lot in await call(session, "get_expiring_lots", {"days": 60}):
                    print(f"  {lot['product_sku']:<9} lot {lot['lot_number']:<8} {lot['quantity']} {lot['unit']} "
                          f"expires {lot['expiry_date']} ({lot['days_left']} days)")

                # Matching a buyer's request: 20 or more tons of basmati, with the paperwork that covers it.
                print("\nLots that can fill a request for 20+ units of RIC-BAS:")
                lots = await call(session, "find_available_lots", {"sku": "RIC-BAS", "min_quantity": "20"})
                for lot in lots:
                    where = ", ".join(f"{w['warehouse_code']} {w['quantity']}" for w in lot["warehouses"])
                    print(f"  lot {lot['lot_number']}: {lot['total_quantity']} {lot['unit']} "
                          f"from {lot['origin'] or 'unknown origin'} | {where} | specs {json.dumps(lot['specs'])}")
                    papers = await call(session, "list_certificates",
                                        {"sku": "RIC-BAS", "lot_number": lot["lot_number"]})
                    for c in papers:
                        print(f"      certificate: {c['title']} ({c['certificate_type']}, {c['status']})")


if __name__ == "__main__":
    asyncio.run(main())
