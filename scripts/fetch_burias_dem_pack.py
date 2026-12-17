#!/usr/bin/env python3
"""
Pre-cache real AWS Open Data Mapzen Terrarium DEM PNG tiles for Burias Island
(San Pascual + Claveria) and surrounding mainland microwave donor ridges
(Balatan, Pasacao, San Andres Quezon) so LGU demos run 100% offline.

Encoding: elevation_m = (R * 256 + G + B / 256) - 32768
Source:   https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
"""

from __future__ import annotations

import json
import math
import os
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

OUT_DIR = Path(__file__).resolve().parent.parent / "public" / "data" / "dem-pack"
TERRARIUM_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"

# Coverage zones:
# z=10: Wide Burias Pass + mainland donor ridges (Balatan, Pasacao, San Andres, Masbate)
# z=11: Detailed Burias Island (San Pascual, Sombrero, Animasola, Claveria) + nearby donor ridges
# z=12: Regional solver tiles (~38 m/px) covering Burias + mainland donor ridges
# z=13: High-resolution Burias Island topography (~19 m/px) for crisp 3D ridges, valleys & RF solver
ZONES = [
    {"z": 10, "min_lat": 12.65, "max_lat": 13.60, "min_lon": 122.55, "max_lon": 123.50},
    {"z": 11, "min_lat": 12.78, "max_lat": 13.54, "min_lon": 122.64, "max_lon": 123.34},
    {"z": 12, "min_lat": 12.78, "max_lat": 13.54, "min_lon": 122.64, "max_lon": 123.34},
    {"z": 13, "min_lat": 12.82, "max_lat": 13.22, "min_lon": 122.88, "max_lon": 123.30},
]


def lon_to_tile_x(lon: float, z: int) -> int:
    return int(math.floor((lon + 180.0) / 360.0 * (1 << z)))


def lat_to_tile_y(lat: float, z: int) -> int:
    rad = math.radians(lat)
    return int(
        math.floor(
            (1.0 - math.log(math.tan(rad) + 1.0 / math.cos(rad)) / math.pi)
            / 2.0
            * (1 << z)
        )
    )


def download_tile(z: int, x: int, y: int) -> tuple[str, int, bool]:
    target = OUT_DIR / str(z) / str(x) / f"{y}.png"
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists() and target.stat().st_size > 100:
        return (f"{z}/{x}/{y}", target.stat().st_size, False)

    url = TERRARIUM_URL.format(z=z, x=x, y=y)
    req = urllib.request.Request(url, headers={"User-Agent": "BuriasRFSimulator/1.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = resp.read()
    target.write_bytes(data)
    return (f"{z}/{x}/{y}", len(data), True)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    tasks: list[tuple[int, int, int]] = []
    zone_bounds = []

    for zone in ZONES:
        z = zone["z"]
        x_min = lon_to_tile_x(zone["min_lon"], z)
        x_max = lon_to_tile_x(zone["max_lon"], z)
        y_min = lat_to_tile_y(zone["max_lat"], z)
        y_max = lat_to_tile_y(zone["min_lat"], z)
        zone_bounds.append(
            {
                "z": z,
                "xMin": x_min,
                "xMax": x_max,
                "yMin": y_min,
                "yMax": y_max,
                "bbox": [
                    zone["min_lon"],
                    zone["min_lat"],
                    zone["max_lon"],
                    zone["max_lat"],
                ],
            }
        )
        for x in range(x_min, x_max + 1):
            for y in range(y_min, y_max + 1):
                tasks.append((z, x, y))

    print(f"Fetching {len(tasks)} AWS Terrarium DEM tiles into {OUT_DIR}...")
    total_bytes = 0
    downloaded = 0
    cached = 0
    failed = 0

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = {pool.submit(download_tile, z, x, y): (z, x, y) for z, x, y in tasks}
        for fut in as_completed(futures):
            try:
                key, size, was_new = fut.result()
                total_bytes += size
                if was_new:
                    downloaded += 1
                else:
                    cached += 1
            except Exception as exc:
                failed += 1
                print(f"  WARN failed {futures[fut]}: {exc}")

    manifest = {
        "source": "AWS Open Data Mapzen Terrarium (SRTM/Copernicus bare-earth composite)",
        "encoding": "terrarium",
        "formula": "(R * 256 + G + B / 256) - 32768",
        "generatedAtUtc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "tileCount": downloaded + cached,
        "totalBytes": total_bytes,
        "zones": zone_bounds,
    }
    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(
        f"Done: {downloaded} downloaded, {cached} cached, {failed} failed "
        f"({total_bytes / 1024:.1f} KB total)."
    )


if __name__ == "__main__":
    main()
