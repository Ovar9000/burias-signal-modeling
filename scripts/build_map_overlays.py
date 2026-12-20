"""
Build offline GeoJSON map overlays for Burias Island (San Pascual & Claveria):
  1. public/data/burias-barangays.geojson
     - All 44 official NAMRIA / PSA barangay polygons (via OCHA COD-AB / faeldon/philippines-json-maps),
       matched 1:1 to src/data/burias-population.json
     - Deduplicated inland inter-barangay border polylines (`kind: 'barangay-seam'`) extracted from
       raw shared topology before simplification (zero sliver gaps, clean dashed/solid strokes)
     - Municipal boundary divider (`kind: 'municipality-divider'`) separating San Pascual & Claveria
  2. public/data/burias-roads.geojson
     - Real OpenStreetMap road network across Burias Island classified into:
       arterial (primary/secondary/tertiary), collector (unclassified inter-barangay roads),
       local (residential/service town streets), and track (rural paths/trails).

Usage: python scripts/build_map_overlays.py
"""
from collections import defaultdict
import io
import json
import math
import re
import unicodedata
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
POP_JSON = ROOT / "src" / "data" / "burias-population.json"
OUT_BARANGAYS = ROOT / "public" / "data" / "burias-barangays.geojson"
OUT_ROADS = ROOT / "public" / "data" / "burias-roads.geojson"

OUTLINES_URL = (
    "https://github.com/faeldon/philippines-json-maps/releases/download/v1.1.1/geojson-hires.zip"
)
MUNICIPALITY_PSGC = {
    "San Pascual": 504120000,
    "Claveria": 504107000,
}

# Full Burias Island bounding box (San Pascual north & Sombrero/Animasola down to southern Claveria)
ROADS_BBOX = (12.66, 122.82, 13.25, 123.34)  # (south, west, north, east)

OVERPASS_ENDPOINTS = [
    "https://overpass.openstreetmap.fr/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]


class RangeZipFile(io.RawIOBase):
    """Read only the central directory + 2 municipality JSON files from the 93 MB release zip."""

    CHUNK = 1 << 17

    def __init__(self, url: str):
        self.pos = 0
        self.cache: dict[int, bytes] = {}
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "burias-rf-simulator/1.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            self.url = r.geturl()
            self.size = int(r.headers["Content-Length"])

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.pos

    def seek(self, offset: int, whence: int = 0) -> int:
        if whence == 0:
            self.pos = offset
        elif whence == 1:
            self.pos += offset
        else:
            self.pos = self.size + offset
        return self.pos

    def read(self, n: int = -1) -> bytes:
        end = self.size if n < 0 else min(self.pos + n, self.size)
        out = bytearray()
        while self.pos < end:
            c = self.pos // self.CHUNK
            if c not in self.cache:
                lo = c * self.CHUNK
                hi = min((c + 1) * self.CHUNK, self.size) - 1
                req = urllib.request.Request(
                    self.url,
                    headers={"Range": f"bytes={lo}-{hi}", "User-Agent": "burias-rf-simulator/1.0"},
                )
                with urllib.request.urlopen(req, timeout=30) as r:
                    self.cache[c] = r.read()
            start = self.pos - c * self.CHUNK
            take = min(end - self.pos, len(self.cache[c]) - start)
            out += self.cache[c][start : start + take]
            self.pos += take
        return bytes(out)

    def readinto(self, b) -> int:
        data = self.read(len(b))
        b[: len(data)] = data
        return len(data)


def norm_name(text: str) -> str:
    s = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii").lower()
    s = re.sub(r"\(.*?\)", "", s)
    s = re.sub(r"[^a-z0-9]+", "", s)
    return s


def pt_line_dist_deg(pt, a, b) -> float:
    ax, ay = a
    bx, by = b
    px, py = pt
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def simplify_dp(coords: list[list[float]], tol_deg: float) -> list[list[float]]:
    if len(coords) <= 2:
        return coords
    keep = [False] * len(coords)
    keep[0] = True
    keep[-1] = True
    stack = [(0, len(coords) - 1)]
    while stack:
        lo, hi = stack.pop()
        max_d = -1.0
        idx = -1
        for i in range(lo + 1, hi):
            d = pt_line_dist_deg(coords[i], coords[lo], coords[hi])
            if d > max_d:
                max_d = d
                idx = i
        if max_d > tol_deg and idx != -1:
            keep[idx] = True
            stack.append((lo, idx))
            stack.append((idx, hi))
    return [c for c, k in zip(coords, keep) if k]


def round_coords(coords: list[list[float]], digits: int = 5) -> list[list[float]]:
    out = []
    for c in coords:
        pt = [round(c[0], digits), round(c[1], digits)]
        if not out or out[-1] != pt:
            out.append(pt)
    return out


def simplify_ring(ring: list[list[float]], tol_deg: float = 0.0001) -> list[list[float]]:
    if len(ring) < 4:
        return round_coords(ring)
    closed = ring[0] == ring[-1]
    pts = ring[:-1] if closed else ring
    half = len(pts) // 2
    part_a = simplify_dp(pts[: half + 1], tol_deg)
    part_b = simplify_dp(pts[half:] + [pts[0]], tol_deg)
    merged = round_coords(part_a[:-1] + part_b)
    if len(merged) >= 3 and merged[0] != merged[-1]:
        merged.append(merged[0])
    return merged


def simplify_geometry(geom: dict, tol_deg: float = 0.0001) -> dict:
    gtype = geom["type"]
    if gtype == "Polygon":
        rings = [simplify_ring(r, tol_deg) for r in geom["coordinates"]]
        rings = [r for r in rings if len(r) >= 4]
        return {"type": "Polygon", "coordinates": rings}
    if gtype == "MultiPolygon":
        polys = []
        for poly in geom["coordinates"]:
            rings = [simplify_ring(r, tol_deg) for r in poly]
            rings = [r for r in rings if len(r) >= 4]
            if rings:
                polys.append(rings)
        return {"type": "MultiPolygon", "coordinates": polys}
    return geom


def iter_rings(geom: dict):
    if geom["type"] == "Polygon":
        for r in geom["coordinates"]:
            yield r
    elif geom["type"] == "MultiPolygon":
        for poly in geom["coordinates"]:
            for r in poly:
                yield r


def stitch_undirected_edges(edges: set[tuple[tuple[float, float], tuple[float, float]]]) -> list[list[list[float]]]:
    """Chain undirected graph segments into maximal continuous polylines."""
    adj: dict[tuple[float, float], list[tuple[float, float]]] = defaultdict(list)
    for a, b in edges:
        adj[a].append(b)
        adj[b].append(a)

    visited: set[tuple[tuple[float, float], tuple[float, float]]] = set()

    def ekey(u, v):
        return (u, v) if u < v else (v, u)

    lines: list[list[list[float]]] = []

    # Start from degree != 2 junctions/endpoints first
    starts = [v for v, nbrs in adj.items() if len(nbrs) != 2]
    for start in starts:
        for nxt in adj[start]:
            ek = ekey(start, nxt)
            if ek in visited:
                continue
            visited.add(ek)
            chain = [start, nxt]
            cur = nxt
            while len(adj[cur]) == 2:
                cand = [n for n in adj[cur] if ekey(cur, n) not in visited]
                if not cand:
                    break
                n = cand[0]
                visited.add(ekey(cur, n))
                chain.append(n)
                cur = n
            lines.append([[p[0], p[1]] for p in chain])

    # Any remaining closed loops
    for a, b in list(edges):
        ek = ekey(a, b)
        if ek in visited:
            continue
        visited.add(ek)
        chain = [a, b]
        cur = b
        while True:
            cand = [n for n in adj[cur] if ekey(cur, n) not in visited]
            if not cand:
                break
            n = cand[0]
            visited.add(ekey(cur, n))
            chain.append(n)
            cur = n
        lines.append([[p[0], p[1]] for p in chain])

    return lines


def extract_topological_seams(
    raw_items: list[tuple[dict, dict]],
) -> tuple[list[list[list[float]]], list[list[list[float]]]]:
    """
    Extract deduplicated inland barangay boundary seams and the San Pascual / Claveria
    municipal divider directly from the raw unsimplified NAMRIA/PSA rings.
    """
    edge_barangays: dict[tuple[tuple[float, float], tuple[float, float]], set[str]] = defaultdict(set)
    edge_munis: dict[tuple[tuple[float, float], tuple[float, float]], set[str]] = defaultdict(set)

    for meta, geom in raw_items:
        bid = meta["id"]
        muni = meta["municipality"]
        for ring in iter_rings(geom):
            for i in range(len(ring) - 1):
                a = (round(ring[i][0], 5), round(ring[i][1], 5))
                b = (round(ring[i + 1][0], 5), round(ring[i + 1][1], 5))
                if a == b:
                    continue
                ek = (a, b) if a < b else (b, a)
                edge_barangays[ek].add(bid)
                edge_munis[ek].add(muni)

    muni_edges = {ek for ek, ms in edge_munis.items() if len(ms) >= 2}
    # Inland barangay seams excluding the municipal divider (so they never double-draw)
    bgy_edges = {ek for ek, bs in edge_barangays.items() if len(bs) >= 2 and ek not in muni_edges}

    bgy_lines = [
        round_coords(simplify_dp(line, 0.00008), 5)
        for line in stitch_undirected_edges(bgy_edges)
        if len(line) >= 2
    ]
    muni_lines = [
        round_coords(simplify_dp(line, 0.00008), 5)
        for line in stitch_undirected_edges(muni_edges)
        if len(line) >= 2
    ]
    return bgy_lines, muni_lines


def build_barangays():
    pop = json.loads(POP_JSON.read_text(encoding="utf-8"))
    by_key: dict[tuple[str, str], dict] = {}
    for b in pop["barangays"]:
        by_key[(b["municipality"], norm_name(b["name"]))] = b

    print("Fetching NAMRIA/PSA barangay polygons via HTTP range zip...")
    rz = RangeZipFile(OUTLINES_URL)
    raw_items: list[tuple[dict, dict]] = []
    matched_ids = set()
    with zipfile.ZipFile(rz) as z:
        for muni, psgc in MUNICIPALITY_PSGC.items():
            entry = f"geojson/municities/hires/bgysubmuns-municity-{psgc}.0.1.json"
            raw = json.loads(z.read(entry))
            for f in raw["features"]:
                props = f.get("properties", {})
                raw_name = props.get("adm4_en") or props.get("ADM4_EN") or props.get("NAME_3") or ""
                key = (muni, norm_name(raw_name))
                meta = by_key.get(key)
                if not meta:
                    nraw = norm_name(raw_name)
                    for (km, kn), val in by_key.items():
                        if km == muni and (kn in nraw or nraw in kn):
                            meta = val
                            break
                if not meta:
                    raise RuntimeError(f"Unmatched barangay in {muni}: {raw_name!r}")

                matched_ids.add(meta["id"])
                raw_items.append((meta, f["geometry"]))

    if len(matched_ids) != len(pop["barangays"]):
        missing = {b["id"] for b in pop["barangays"]} - matched_ids
        raise RuntimeError(f"Missing barangays: {missing}")

    # Extract exact topological shared inland seams & municipal divider before simplifying rings
    bgy_seams, muni_seams = extract_topological_seams(raw_items)

    features = []
    for meta, raw_geom in raw_items:
        geom = simplify_geometry(raw_geom, tol_deg=0.00009)
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "kind": "barangay",
                    "id": meta["id"],
                    "name": meta["name"],
                    "municipality": meta["municipality"],
                    "people": meta["people"],
                    "labelLng": meta["lng"],
                    "labelLat": meta["lat"],
                },
                "geometry": geom,
            }
        )

    if bgy_seams:
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "kind": "barangay-seam",
                    "name": "Inter-Barangay Boundaries",
                },
                "geometry": {
                    "type": "MultiLineString",
                    "coordinates": bgy_seams,
                },
            }
        )

    if muni_seams:
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "kind": "municipality-divider",
                    "name": "San Pascual / Claveria Boundary",
                },
                "geometry": {
                    "type": "MultiLineString",
                    "coordinates": muni_seams,
                },
            }
        )

    fc = {
        "type": "FeatureCollection",
        "metadata": {
            "source": "NAMRIA / PSA via OCHA COD-AB (faeldon/philippines-json-maps v1.1.1, indicative boundaries)",
            "barangayCount": len(matched_ids),
            "inlandSeamCount": len(bgy_seams),
            "municipalDividerSegments": len(muni_seams),
        },
        "features": features,
    }
    OUT_BARANGAYS.write_text(json.dumps(fc, separators=(",", ":")), encoding="utf-8")
    print(
        f"Wrote {OUT_BARANGAYS.name}: {len(matched_ids)} barangays, "
        f"{len(bgy_seams)} inland seams, {len(muni_seams)} municipal divider lines, "
        f"{OUT_BARANGAYS.stat().st_size:,} bytes"
    )


def classify_highway(hw: str) -> str | None:
    if hw in {
        "trunk",
        "trunk_link",
        "primary",
        "primary_link",
        "secondary",
        "secondary_link",
        "tertiary",
        "tertiary_link",
    }:
        return "arterial"
    if hw in {"unclassified"}:
        return "collector"
    if hw in {"residential", "living_street", "service", "road"}:
        return "local"
    if hw in {"track", "path", "footway", "bridleway", "cycleway", "pedestrian", "steps"}:
        return "track"
    return None


def build_roads():
    s, w, n, e = ROADS_BBOX
    query = (
        f'[out:json][timeout:60];'
        f'way["highway"]({s},{w},{n},{e});'
        f'(._;>;);'
        f'out body;'
    )
    payload = urllib.parse.urlencode({"data": query}).encode("utf-8")
    osm = None
    last_err = None
    for ep in OVERPASS_ENDPOINTS:
        try:
            print(f"Fetching Burias Island OSM roads from {ep}...")
            req = urllib.request.Request(
                ep,
                data=payload,
                headers={"User-Agent": "burias-rf-simulator/1.0"},
            )
            with urllib.request.urlopen(req, timeout=75) as r:
                osm = json.loads(r.read().decode("utf-8"))
                break
        except Exception as err:
            print(f"  failed ({err}), trying next mirror...")
            last_err = err
    if osm is None:
        raise RuntimeError(f"All Overpass endpoints failed: {last_err}")

    nodes: dict[int, tuple[float, float]] = {}
    ways = []
    for el in osm.get("elements", []):
        if el["type"] == "node":
            nodes[el["id"]] = (el["lon"], el["lat"])
        elif el["type"] == "way":
            ways.append(el)

    features = []
    counts = {"arterial": 0, "collector": 0, "local": 0, "track": 0}
    for way in ways:
        tags = way.get("tags", {})
        hw = tags.get("highway", "")
        road_class = classify_highway(hw)
        if not road_class:
            continue
        raw_pts = [list(nodes[nid]) for nid in way.get("nodes", []) if nid in nodes]
        if len(raw_pts) < 2:
            continue

        tol = 0.00003 if road_class in ("arterial", "collector") else 0.000045
        coords = round_coords(simplify_dp(raw_pts, tol), 5)
        if len(coords) < 2:
            continue

        props = {
            "class": road_class,
            "highway": hw,
        }
        name = tags.get("name") or tags.get("official_name") or tags.get("alt_name")
        ref = tags.get("ref")
        surface = tags.get("surface")
        if name:
            props["name"] = name
        if ref:
            props["ref"] = ref
        if surface:
            props["surface"] = surface

        features.append(
            {
                "type": "Feature",
                "properties": props,
                "geometry": {"type": "LineString", "coordinates": coords},
            }
        )
        counts[road_class] += 1

    fc = {
        "type": "FeatureCollection",
        "metadata": {
            "source": "OpenStreetMap contributors (ODbL)",
            "bbox": list(ROADS_BBOX),
            "counts": counts,
        },
        "features": features,
    }
    OUT_ROADS.write_text(json.dumps(fc, separators=(",", ":")), encoding="utf-8")
    print(
        f"Wrote {OUT_ROADS.name}: {len(features)} ways {counts}, "
        f"{OUT_ROADS.stat().st_size:,} bytes"
    )


if __name__ == "__main__":
    build_barangays()
    build_roads()
