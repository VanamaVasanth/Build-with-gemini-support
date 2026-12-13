import argparse
import logging
import sys

from app import models  # noqa: F401  (registers the tables)
from app.config import get_settings
from app.database import Base, engine
from app.mcp_server.auth import principal_for_key, set_stdio_principal
from app.mcp_server.server import create_http_app, mcp


def main() -> int:
    parser = argparse.ArgumentParser(prog="python -m app.mcp_server",
                                     description="Read-only MCP server for the inventory")
    parser.add_argument("--transport", choices=["stdio", "http"], default="stdio",
                        help="stdio: launched by the client app (default). http: a network service")
    parser.add_argument("--host", default="127.0.0.1", help="http only (default 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8001, help="http only (default 8001)")
    args = parser.parse_args()

    # stdout belongs to the protocol over stdio, so all logging goes to stderr.
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    Base.metadata.create_all(bind=engine)  # makes sure the api_keys table exists

    if args.transport == "stdio":
        key = get_settings().mcp_api_key
        if key:
            principal = principal_for_key(key)
            if principal is None:
                print("MCP_API_KEY is invalid, revoked or expired. Fix it or unset it to run with "
                      "public access only.", file=sys.stderr)
                return 2
            set_stdio_principal(principal)
            logging.getLogger("inventory.mcp").info("stdio started with key '%s' (%s)",
                                                    principal.name, principal.key_prefix)
        else:
            logging.getLogger("inventory.mcp").info("stdio started without a key: public tools only")
        mcp.run("stdio")
        return 0

    import uvicorn

    if args.host not in ("127.0.0.1", "localhost", "::1"):
        print("Note: API keys are sent in request headers. Serve this over HTTPS "
              "(for example behind a reverse proxy) before exposing it beyond your own machine.",
              file=sys.stderr)
    uvicorn.run(create_http_app(), host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
