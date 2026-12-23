#!/usr/bin/env python3
"""
The communication towers shown around Burias Island, within 300 km of San Pascual.

They are for looking at only: the signal prediction uses the towers in src/data/existingTowers.ts.

  python scripts/build_regional_towers.py --cache some/folder
      Towers people have mapped in OpenStreetMap (ODbL), fetched in tiles. The free servers often refuse,
      so finished tiles are kept in the cache folder and running it again fetches only the missing ones.
      Nothing is written until every tile is there.

  python scripts/build_regional_towers.py --opencellid path/to/515.csv.gz
      A real download from https://opencellid.org (needs a free account).

Never fill gaps with made-up towers: whoever looks at the map takes each dot for a real one.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import math
import re
import time
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path
from typing import Any

CENTER_LAT = 13.1267
CENTER_LON = 122.9821
MAX_RADIUS_KM = 300.0
EARTH_RADIUS_KM = 6371.0

OUT_GEOJSON = Path(__file__).resolve().parent.parent / "public" / "data" / "regional-towers.geojson"

OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.openstreetmap.fr/api/interpreter",
]
TILE_DEG = 1.4
TILES = [(lat, lon) for lat in (10.4, 11.8, 13.2, 14.6) for lon in (120.2, 121.6, 123.0, 124.4)]

# Radio and TV masts, police, weather and the like carry no phone signal
NOT_FOR_PHONES = re.compile(
    r"\b(abs-?cbn|gma|broadcast\w*|radio|fm|am|d[wxyz][a-z]{2}|ptv|tv\w*|television|cable\w*|catv|mediascape|pagasa|atmospheric"
    r"|weather|coast guard|police|pnp|afp|airport|caap|ngcp|meralco|navy|army)\b"
)

MNC_TO_CARRIER = {1: "Globe", 2: "Globe", 3: "Smart", 5: "Smart", 66: "DITO"}
CARRIER_TO_MNC = {"Globe": 2, "Smart": 3, "DITO": 66, "Custom": 0}
RADIO_NORMALIZE = {"GSM": "2G", "UMTS": "3G", "LTE": "4G LTE", "NR": "5G NR"}

# The towers on Burias that the signal prediction uses. Keep in step with EXISTING_SPOTS in src/data/presets.ts.
SEEN = "Seen on satellite photos"
BURIAS_TOWERS = [
    ("burias-sp-globe", 13.12837, 122.97875, "Globe", None, "Bolod, San Pascual", SEEN),
    ("burias-sp-smart", 13.1284, 122.97897, "Smart", None, "Bolod, San Pascual", f"{SEEN}. Operator assumed"),
    ("burias-bolod-mast", 13.12582, 122.98695, "Custom", None, "Bolod, San Pascual", f"{SEEN}. Operator not known"),
    ("burias-claveria", 12.9029, 123.2457, "Custom", None, "Claveria town", "Assumed for the prediction"),
]


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (
        math.sin((p2 - p1) / 2) ** 2
        + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    )
    return 2.0 * EARTH_RADIUS_KM * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def feature(
    tower_id: str, lat: float, lon: float, carrier: str, radio: str | None, locality: str, status: str, source: str
) -> dict[str, Any]:
    props: dict[str, Any] = {
        "id": tower_id,
        "carrier": carrier,
        "mnc": CARRIER_TO_MNC[carrier],
        "distanceKm": round(haversine_km(CENTER_LAT, CENTER_LON, lat, lon), 1),
        "locality": locality,
        "verification": status,
        "source": source,
    }
    if radio:
        props["radio"] = radio
    return {
        "type": "Feature",
        "geometry": {"type": "Point", "coordinates": [round(lon, 5), round(lat, 5)]},
        "properties": props,
    }


def burias_towers() -> list[dict[str, Any]]:
    return [
        feature(i, lat, lon, carrier, radio, place, "verified" if source.startswith(SEEN) else "estimated", source)
        for i, lat, lon, carrier, radio, place, source in BURIAS_TOWERS
    ]


def fetch_tile(lat: float, lon: float) -> dict[str, Any] | None:
    box = f"({lat},{lon},{round(lat + TILE_DEG, 2)},{round(lon + TILE_DEG, 2)})"
    kinds = ('"tower:type"="communication"', '"man_made"="communications_tower"', '"communication:mobile_phone"')
    query = f"[out:json][timeout:40];({''.join(f'nwr[{k}]{box};' for k in kinds)});out tags center;"
    for server in OVERPASS:
        try:
            request = urllib.request.Request(
                server,
                data=urllib.parse.urlencode({"data": query}).encode(),
                headers={"User-Agent": "python-map-data-check/1.0"},
            )
            answer = json.loads(urllib.request.urlopen(request, timeout=45).read())
            if "remark" not in answer:  # a remark means the server gave up halfway
                return answer
        except (OSError, ValueError):
            pass
        time.sleep(2)
    return None


def fetch_osm(cache: Path) -> tuple[list[dict[str, Any]], str]:
    cache.mkdir(parents=True, exist_ok=True)
    elements: dict[tuple[str, int], dict[str, Any]] = {}
    stamps, missing = [], []
    for lat, lon in TILES:
        file = cache / f"osm_{lat}_{lon}.json"
        if not file.exists():
            answer = fetch_tile(lat, lon)
            if answer is None:
                missing.append((lat, lon))
                continue
            file.write_text(json.dumps(answer), encoding="utf-8")
        answer = json.loads(file.read_text(encoding="utf-8"))
        stamps.append(answer["osm3s"]["timestamp_osm_base"][:10])
        for e in answer["elements"]:
            elements[(e["type"], e["id"])] = e
    if missing:
        raise SystemExit(f"{len(missing)} of {len(TILES)} tiles could not be fetched, run it again later: {missing}")
    return list(elements.values()), min(stamps)


def is_phone_tower(tags: dict[str, str]) -> bool:
    if tags.get("communication:mobile_phone") == "no":
        return False
    if any(k.startswith(("disused:", "abandoned:", "razed:", "demolished:")) for k in tags):
        return False
    if tags.get("communication:mobile_phone"):
        return True
    if any(tags.get(f"communication:{k}") == "yes" for k in ("television", "radio", "amateur_radio", "microwave")):
        return False
    words = " ".join(tags.get(k, "") for k in ("name", "operator", "brand", "description")).lower()
    return not NOT_FOR_PHONES.search(words)


def carrier_of(tags: dict[str, str]) -> str:
    words = " ".join(tags.get(k, "") for k in ("operator", "brand", "network", "name")).lower()
    found = {
        name
        for name, keys in {"Globe": ("globe",), "Smart": ("smart", "sun cellular", "pldt"), "DITO": ("dito",)}.items()
        if any(k in words for k in keys)
    }
    return found.pop() if len(found) == 1 else "Custom"


def from_osm(elements: list[dict[str, Any]]) -> list[dict[str, Any]]:
    features: list[dict[str, Any]] = []
    taken: list[tuple[float, float]] = []
    # Those with a known operator first, so of two entries for one tower the better one stays
    for e in sorted(elements, key=lambda e: (carrier_of(e.get("tags", {})) == "Custom", e["type"], e["id"])):
        tags = e.get("tags", {})
        spot = e if "lat" in e else e.get("center")
        if not spot or not is_phone_tower(tags):
            continue
        lat, lon = spot["lat"], spot["lon"]
        if haversine_km(CENTER_LAT, CENTER_LON, lat, lon) > MAX_RADIUS_KM:
            continue
        if any(abs(lat - a) < 0.0001 and abs(lon - b) < 0.0001 for a, b in taken):
            continue
        taken.append((lat, lon))
        place = tags.get("name") or tags.get("operator") or ""
        features.append(
            feature(f"osm-{e['type'][0]}{e['id']}", lat, lon, carrier_of(tags), None, place, "estimated", "OpenStreetMap")
        )
    return features


def from_opencellid(csv_path: Path) -> list[dict[str, Any]]:
    opener = gzip.open if csv_path.suffix == ".gz" else open
    features = []
    with opener(csv_path, "rt", encoding="utf-8", errors="ignore") as f:
        for i, row in enumerate(csv.DictReader(f)):
            try:
                if int(row["mcc"]) != 515 or int(row["net"]) not in MNC_TO_CARRIER:
                    continue
                carrier, lat, lon = MNC_TO_CARRIER[int(row["net"])], float(row["lat"]), float(row["lon"])
            except (KeyError, ValueError):
                continue
            if haversine_km(CENTER_LAT, CENTER_LON, lat, lon) <= MAX_RADIUS_KM:
                radio = RADIO_NORMALIZE.get((row.get("radio") or "").upper())
                features.append(
                    feature(f"ocid-{row.get('cell') or i}", lat, lon, carrier, radio, "", "estimated", "OpenCelliD")
                )
    return features


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--cache", type=Path, default=Path("node_modules/.cache/osm-towers"))
    parser.add_argument("--opencellid", type=Path, default=None)
    args = parser.parse_args()

    if args.opencellid:
        found, date, source = from_opencellid(args.opencellid), time.strftime("%Y-%m-%d"), "OpenCelliD"
    else:
        elements, date = fetch_osm(args.cache)
        found, source = from_osm(elements), "OpenStreetMap"

    features = burias_towers() + sorted(found, key=lambda f: f["properties"]["distanceKm"])
    collection = {
        "type": "FeatureCollection",
        "metadata": {
            "radiusKm": MAX_RADIUS_KM,
            "snapshotDate": date,
            "source": source,
            "license": "Open Database License (ODbL), (c) OpenStreetMap contributors" if source == "OpenStreetMap" else "CC BY-SA 4.0",
            "towerCount": len(features),
        },
        "features": features,
    }
    OUT_GEOJSON.write_text(json.dumps(collection, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {len(features)} towers ({len(BURIAS_TOWERS)} on Burias) to {OUT_GEOJSON.name}, data of {date}.")
    print("Operators:", dict(Counter(f["properties"]["carrier"] for f in features)))


if __name__ == "__main__":
    main()
