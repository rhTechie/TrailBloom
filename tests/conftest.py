"""Shared pytest helpers (pure stdlib PNG builder + point factories)."""
from __future__ import annotations

import struct
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import pytest

from backend.app.domain.models import NormalizedPoint

BASE_UTC_MS = 1767225600000  # 2026-01-01T00:00:00Z


def pytest_configure(config):
    """Give each session a brand-new temp root so pytest never bulk-deletes old numbered tmp dirs.

    (WorkBuddy's sandbox bulk-delete guard flags pytest's automatic cleanup of previous tmp dirs
    containing dozens of .json.gz / .sqlite files and aborts the process with SystemExit(1).)
    """
    import tempfile
    config.option.basetemp = tempfile.mkdtemp(prefix="trailbloom_pytest_")


def utc_ms(dt: datetime) -> int:
    return int(dt.replace(tzinfo=timezone.utc).timestamp() * 1000)


def make_norm_point(
    ts_ms: int,
    lat: float = 31.23,
    lon: float = 121.47,
    speed: Optional[float] = 5.0,
    alt: Optional[float] = 10.0,
    hr: Optional[int] = None,
    power: Optional[int] = None,
    dist: Optional[float] = None,
    cad: Optional[int] = None,
) -> NormalizedPoint:
    return NormalizedPoint(
        timestampUtcMs=ts_ms, latitudeWgs84=lat, longitudeWgs84=lon,
        speedMps=speed, altitudeM=alt, heartRateBpm=hr, powerW=power,
        distanceM=dist, cadenceRpm=cad,
    )


def make_valid_png(width: int = 32, height: int = 16, rgb: tuple[int, int, int] = (37, 99, 235)) -> bytes:
    """Construct a spec-valid PNG file with pure stdlib (signature, IHDR CRC, IDAT, IEND)."""
    def chunk(ctype: bytes, data: bytes) -> bytes:
        length = struct.pack(">I", len(data))
        crc = struct.pack(">I", zlib.crc32(ctype + data) & 0xFFFFFFFF)
        return length + ctype + data + crc

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + bytes(rgb) * width for _ in range(height))
    idat = zlib.compress(raw)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


@pytest.fixture
def sample_png_bytes() -> bytes:
    return make_valid_png()
