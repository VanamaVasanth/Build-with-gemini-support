"""API key authentication for the MCP server.

Three states, decided per request:

* no key sent        -> anonymous: public tools only
* valid key sent     -> inventory read access
* invalid key sent   -> HTTP 401 for the whole request (wrong, revoked or expired key).
                        This is deliberate: an app with a broken key should fail loudly,
                        not quietly fall back to public access.

The key is checked against stored hashes. A header is never trusted as an identity claim;
only the result of that check is.
"""
import logging
from dataclasses import dataclass
from datetime import datetime

import anyio
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.database import SessionLocal
from app.services.api_keys import verify_api_key

log = logging.getLogger("inventory.mcp")

SCOPE_KEY = "inventory_principal"


@dataclass(frozen=True)
class Principal:
    key_id: int
    name: str
    key_prefix: str
    expires_at: datetime | None


def extract_key(headers: Headers) -> str | None:
    """`Authorization: Bearer <key>` or `X-API-Key: <key>`. Bearer wins if both are present."""
    authorization = headers.get("authorization", "")
    scheme, _, value = authorization.partition(" ")
    if scheme.lower() == "bearer" and value.strip():
        return value.strip()
    api_key = headers.get("x-api-key", "").strip()
    return api_key or None


def principal_for_key(raw_key: str) -> Principal | None:
    with SessionLocal() as db:
        record = verify_api_key(db, raw_key)
        if record is None:
            return None
        return Principal(key_id=record.id, name=record.name, key_prefix=record.key_prefix,
                         expires_at=record.expires_at)


class ApiKeyMiddleware:
    """Validates the key once per HTTP request and records the result in the ASGI scope."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        scope[SCOPE_KEY] = None  # start anonymous, whatever the caller sent
        raw_key = extract_key(Headers(scope=scope))
        if raw_key is not None:
            principal = await anyio.to_thread.run_sync(principal_for_key, raw_key)
            if principal is None:
                log.warning("rejected request with an invalid, revoked or expired API key")
                response = JSONResponse(
                    {"error": "invalid_api_key",
                     "detail": "The API key is invalid, revoked or expired. "
                               "Remove it to use public tools only."},
                    status_code=401,
                    headers={"WWW-Authenticate": 'Bearer realm="inventory"'},
                )
                await response(scope, receive, send)
                return
            scope[SCOPE_KEY] = principal
        await self.app(scope, receive, send)


# Over stdio there are no HTTP requests. The key comes from the launching app's environment,
# is checked once at startup, and applies to that whole process.
_stdio_principal: Principal | None = None


def set_stdio_principal(principal: Principal | None) -> None:
    global _stdio_principal
    _stdio_principal = principal


def current_principal(ctx) -> Principal | None:
    """Who is calling this tool. Anonymous (None) unless a valid key was checked for this request."""
    request = ctx.request_context.request
    if request is None:  # stdio transport
        return _stdio_principal
    return request.scope.get(SCOPE_KEY)
