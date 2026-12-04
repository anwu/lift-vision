"""Zero-dependency configuration loader for Lift Vision (`apps/lift-vision`).

Loads settings in precedence order (lowest to highest):
1. Built-in defaults
2. Repository root `.env` (when running inside the `apps/lift-vision` monorepo layout)
3. App-local `apps/lift-vision/.env`
4. Process OS environment variables (`os.environ`)
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Literal, Optional

APP_ROOT = Path(__file__).resolve().parents[1]
IS_MONOREPO = APP_ROOT.parent.name == "apps"
REPO_ROOT = APP_ROOT.parents[1] if IS_MONOREPO else APP_ROOT

UnitSystem = Literal["metric", "imperial"]
VelocityUnit = Literal["m/s", "ft/s"]

DEFAULT_ALLOWED_ORIGINS = [
    "http://127.0.0.1:5175",
    "http://localhost:5175",
    "http://127.0.0.1:5173",
    "http://localhost:5173",
]


def _strip_unquoted_comment(value: str) -> str:
    return re.sub(r"\s+#.*$", "", value).strip()


def parse_env_file(path: Path) -> dict[str, str]:
    """Parse a `.env` file without requiring external dependencies."""
    if not path.is_file():
        return {}
    parsed: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, raw_val = line.split("=", 1)
        key = key.strip()
        if not key:
            continue
        val = raw_val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]
        elif val and val[0] in ('"', "'"):
            quote = val[0]
            end_idx = val.find(quote, 1)
            val = val[1:end_idx] if end_idx != -1 else val[1:]
        else:
            val = _strip_unquoted_comment(val)
        parsed[key] = val
    return parsed


def _collect_env_sources() -> dict[str, tuple[str, Path]]:
    """Return mapping of env key -> (value, base_dir_for_relative_paths)."""
    merged: dict[str, tuple[str, Path]] = {}

    if IS_MONOREPO:
        root_env = REPO_ROOT / ".env"
        for k, v in parse_env_file(root_env).items():
            merged[k] = (v, REPO_ROOT)

    app_env = APP_ROOT / ".env"
    for k, v in parse_env_file(app_env).items():
        merged[k] = (v, APP_ROOT)

    cwd = Path.cwd()
    for k, v in os.environ.items():
        merged[k] = (v, cwd)

    return merged


def _get_str(sources: dict[str, tuple[str, Path]], key: str, default: str) -> str:
    entry = sources.get(key)
    if entry is None:
        return default
    val = entry[0].strip()
    return val if val else default


def _get_path(sources: dict[str, tuple[str, Path]], key: str, default: Path) -> Path:
    entry = sources.get(key)
    if entry is None:
        return default.resolve()
    raw = entry[0].strip()
    if not raw:
        return default.resolve()
    p = Path(raw).expanduser()
    if not p.is_absolute():
        p = entry[1] / p
    return p.resolve()


def _parse_bool(val: str) -> bool:
    return val.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    unit_system: UnitSystem
    velocity_unit: VelocityUnit
    plate_diameter_mm: float
    data_dir: Path
    videos_dir: Path
    backend_host: str
    backend_port: int
    allowed_origins: list[str]
    max_upload_mb: int
    allow_tunnel_hosts: bool = False


def load_settings() -> Settings:
    """Build and validate Settings from `.env` files and `os.environ`."""
    sources = _collect_env_sources()

    unit_raw = _get_str(sources, "LIFT_VISION_UNIT_SYSTEM", "metric").lower()
    if unit_raw not in ("metric", "imperial"):
        raise ValueError(
            f"LIFT_VISION_UNIT_SYSTEM must be 'metric' or 'imperial', got {unit_raw!r}"
        )
    unit_system: UnitSystem = unit_raw  # type: ignore[assignment]

    vel_raw = _get_str(sources, "LIFT_VISION_VELOCITY_UNIT", "m/s").lower()
    if vel_raw not in ("m/s", "ft/s"):
        raise ValueError(
            f"LIFT_VISION_VELOCITY_UNIT must be 'm/s' or 'ft/s', got {vel_raw!r}"
        )
    velocity_unit: VelocityUnit = vel_raw  # type: ignore[assignment]

    plate_raw = _get_str(sources, "LIFT_VISION_PLATE_DIAMETER_MM", "450.0")
    try:
        plate_diameter_mm = float(plate_raw)
    except ValueError as exc:
        raise ValueError(f"Invalid LIFT_VISION_PLATE_DIAMETER_MM: {plate_raw!r}") from exc
    if not (200.0 <= plate_diameter_mm <= 600.0):
        raise ValueError(
            f"LIFT_VISION_PLATE_DIAMETER_MM must be between 200 and 600, got {plate_diameter_mm}"
        )

    data_dir = _get_path(sources, "LIFT_VISION_DATA_DIR", APP_ROOT / "data")
    videos_dir = _get_path(sources, "LIFT_VISION_VIDEOS_DIR", REPO_ROOT / "data" / "videos")

    backend_host = _get_str(sources, "LIFT_VISION_BACKEND_HOST", "127.0.0.1")

    port_raw = _get_str(sources, "LIFT_VISION_BACKEND_PORT", "8742")
    try:
        backend_port = int(port_raw)
    except ValueError as exc:
        raise ValueError(f"Invalid LIFT_VISION_BACKEND_PORT: {port_raw!r}") from exc
    if not (1 <= backend_port <= 65535):
        raise ValueError(
            f"LIFT_VISION_BACKEND_PORT must be between 1 and 65535, got {backend_port}"
        )

    origins_entry = sources.get("LIFT_VISION_ALLOWED_ORIGINS")
    if origins_entry is not None and origins_entry[0].strip():
        allowed_origins = [
            item.strip().rstrip("/")
            for item in origins_entry[0].split(",")
            if item.strip()
        ]
    else:
        allowed_origins = list(DEFAULT_ALLOWED_ORIGINS)

    upload_raw = _get_str(sources, "LIFT_VISION_MAX_UPLOAD_MB", "250")
    try:
        max_upload_mb = int(upload_raw)
    except ValueError as exc:
        raise ValueError(f"Invalid LIFT_VISION_MAX_UPLOAD_MB: {upload_raw!r}") from exc
    if max_upload_mb < 1:
        raise ValueError(f"LIFT_VISION_MAX_UPLOAD_MB must be >= 1, got {max_upload_mb}")

    allow_tunnel_hosts = _parse_bool(_get_str(sources, "LIFT_VISION_ALLOW_TUNNEL_HOSTS", "false"))

    return Settings(
        unit_system=unit_system,
        velocity_unit=velocity_unit,
        plate_diameter_mm=plate_diameter_mm,
        data_dir=data_dir,
        videos_dir=videos_dir,
        backend_host=backend_host,
        backend_port=backend_port,
        allowed_origins=allowed_origins,
        max_upload_mb=max_upload_mb,
        allow_tunnel_hosts=allow_tunnel_hosts,
    )


@lru_cache(maxsize=1)
def _cached_settings() -> Settings:
    return load_settings()


def get_settings(reload: bool = False) -> Settings:
    """Return cached Settings instance (pass reload=True after env changes)."""
    if reload:
        _cached_settings.cache_clear()
    return _cached_settings()
