"""Settings, read from environment variables or a local .env file."""
import logging
import secrets
from functools import lru_cache
from pathlib import Path

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger("inventory")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # SQLite by default. For PostgreSQL use e.g. postgresql+psycopg://user:pass@host/dbname
    database_url: str = "sqlite:///./inventory.db"

    # Signs login tokens. Set a long random value in production (see .env.example).
    secret_key: str = ""
    access_token_expire_minutes: int = 60

    # Comma-separated origins allowed to call the API from a browser,
    # for example the website: https://www.example.com
    cors_origins: str = ""

    # MCP server. Over stdio the key comes from the environment of the launched process.
    mcp_api_key: str = ""
    # Public hostnames the MCP server is reached at, comma-separated (for example mcp.example.com).
    # Needed when it runs behind a domain name. Localhost is always allowed.
    mcp_allowed_hosts: str = ""

    # Where uploaded certificate files are kept. Empty means a certificate_files folder next to
    # this project. The REST API (which writes) and the MCP server (which reads) must use the
    # same folder, so set an absolute path if they are started from different places.
    certificate_dir: str = ""
    certificate_max_mb: int = Field(default=10, ge=1, le=50)

    @field_validator("secret_key")
    @classmethod
    def _check_secret(cls, value: str) -> str:
        if not value:
            logger.warning(
                "SECRET_KEY is not set. Using a random key for this run, so every login "
                "token stops working when the server restarts. Set SECRET_KEY in .env."
            )
            return secrets.token_urlsafe(48)
        if len(value) < 32:
            raise ValueError("SECRET_KEY must be at least 32 characters")
        return value

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def mcp_allowed_host_list(self) -> list[str]:
        return [h.strip() for h in self.mcp_allowed_hosts.split(",") if h.strip()]

    @property
    def certificate_path(self) -> Path:
        if self.certificate_dir:
            return Path(self.certificate_dir).expanduser().resolve()
        return Path(__file__).resolve().parents[1] / "certificate_files"


@lru_cache
def get_settings() -> Settings:
    return Settings()
