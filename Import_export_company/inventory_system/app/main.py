from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app import models  # noqa: F401  (registers the tables)
from app.config import get_settings
from app.database import Base, engine
from app.errors import InventoryError
from app.routers import auth, certificates, cookbook, lots, products, reports, stock, users, warehouses

DESCRIPTION = """
Inventory and knowledge base for Meridian Trade Co.

* **Inventory** (sign in required): products, warehouses, lots, stock movements and reports.
* **Cookbook**: entries marked `public` can be read by anyone at `/public/cookbook`.
  Entries marked `private` are internal and need a login at `/cookbook`.

To try the protected endpoints here, click **Authorize** and sign in.
"""


@asynccontextmanager
async def lifespan(_: FastAPI):
    Base.metadata.create_all(bind=engine)
    yield


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="Meridian Trade Co. Inventory API",
        description=DESCRIPTION,
        version="1.0.0",
        lifespan=lifespan,
    )

    if settings.cors_origin_list:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.cors_origin_list,
            allow_methods=["GET", "POST", "PATCH", "DELETE"],
            allow_headers=["Authorization", "Content-Type"],
            allow_credentials=False,  # tokens travel in the Authorization header, not cookies
        )

    @app.exception_handler(InventoryError)
    async def inventory_error_handler(_: Request, exc: InventoryError):
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)

    @app.get("/health", tags=["Health"], summary="Liveness check")
    def health():
        return {"status": "ok"}

    for module in (auth, users, products, warehouses, lots, stock, reports, certificates):
        app.include_router(module.router)
    app.include_router(cookbook.router)
    app.include_router(cookbook.public_router)
    return app


app = create_app()
