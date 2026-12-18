"""
Build src/data/burias-population.json: where the people of San Pascual and Claveria live.

Method (dasymetric mapping):
  1. Head counts come from the 2020 Census of Population and Housing, per barangay.
     They add up to the official municipal totals (44,449 and 42,142), which is checked below.
  2. Each barangay's people are placed on the ~90 m cells where homes are seen, half by
     Meta/CIESIN HRSL v1.5 (30 m population grid) and half by roof area in Google Open Buildings v3.
     Each map misses homes the other one finds.
  3. Cells are rounded to whole people so every barangay still adds up to its census count.

Sources
  Census 2020 (PSA), as tabulated by PhilAtlas:
    https://www.philatlas.com/luzon/r05/masbate/san-pascual.html
    https://www.philatlas.com/luzon/r05/masbate/claveria.html
  Barangay outlines (NAMRIA / PSA via OCHA COD-AB, CC BY-IGO, indicative only):
    https://github.com/faeldon/philippines-json-maps
  HRSL (Meta and CIESIN, CC BY 4.0): https://registry.opendata.aws/dataforgood-fb-hrsl/
  Open Buildings v3 (Google, CC BY 4.0): https://sites.research.google/gr/open-buildings/

Usage: python scripts/build_population.py [cache_dir]
Needs numpy, scipy, pillow, tifffile, imagecodecs. The first run streams about 1.1 GB and keeps ~3 MB.
"""
import csv
import gzip
import io
import json
import re
import sys
import tempfile
import unicodedata
import urllib.request
import zipfile
from pathlib import Path

import numpy as np
import tifffile
from PIL import Image, ImageDraw
from scipy.ndimage import gaussian_filter

OUT = Path(__file__).resolve().parent.parent / "src" / "data" / "burias-population.json"
CACHE = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(tempfile.gettempdir()) / "burias-population"

HRSL_URL = (
    "https://dataforgood-fb-data.s3.amazonaws.com/hrsl-cogs/hrsl_general/v1.5/"
    "cog_globallat_10_lon_120_general-v1.5.3.tif"
)
BUILDINGS_URL = (
    "https://storage.googleapis.com/open-buildings-data/v3/polygons_s2_level_4_gzip/33b_buildings.csv.gz"
)
OUTLINES_URL = "https://github.com/faeldon/philippines-json-maps/releases/download/v1.1.1/geojson-hires.zip"

WEST, EAST, SOUTH, NORTH = 122.64, 123.45, 12.60, 13.30
CELL = 1 / 1200  # 3 arc-seconds, ~90 m
FINE = 1 / 7200  # raster used to look up which barangay a point is in
MAX_ROOF_M2 = 200  # schools, churches and warehouses should not count as many homes

MUNICIPALITIES = {
    "San Pascual": {
        "psgc": 504120000,
        "total": 44449,
        "barangays": {
            "Boca Chica": 2756, "Bolod": 3626, "Busing": 1886, "Cueva": 2788, "Dangcalan": 1430,
            "Halabangbaybay": 1150, "Iniwaran": 2360, "Ki-Buaya": 846, "Ki-Romero": 1487, "Laurente": 2752,
            "Mabini": 1779, "Mabuhay": 1410, "Malaking Ilog": 1911, "Mapanique": 1984, "Nazareno": 1298,
            "Pinamasingan": 2005, "Quintina": 1637, "San Jose": 1409, "San Pedro": 3232, "San Rafael": 3140,
            "Santa Cruz": 1945, "Terraplin": 1618,
        },
    },
    "Claveria": {
        "psgc": 504107000,
        "total": 42142,
        "barangays": {
            "Albasan": 1081, "Boca Engaño": 1908, "Buyo": 1938, "Calpi": 1184, "Canomay": 1128,
            "Cawayan": 1491, "Imelda": 1878, "Mababang Baybay": 1457, "Mabiton": 2354, "Manapao": 673,
            "Nabasagan": 1429, "Nonoc": 1631, "Osmeña": 3200, "Pasig": 3222, "Peñafrancia": 1464,
            "Poblacion District I": 3617, "Poblacion District II": 4493, "Quezon": 1482, "San Isidro": 1562,
            "San Ramon": 2271, "San Vicente": 1005, "Taguilid": 1674,
        },
    },
}


class HttpFile(io.RawIOBase):
    """Read parts of a remote file, so only the Burias tiles of the HRSL GeoTIFF are fetched."""

    BLOCK = 1 << 18

    def __init__(self, url):
        self.url, self.pos, self.blocks = url, 0, {}
        head = urllib.request.Request(url, method="HEAD")
        self.size = int(urllib.request.urlopen(head, timeout=60).headers["Content-Length"])

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=0):
        self.pos = offset + (0 if whence == 0 else self.pos if whence == 1 else self.size)
        return self.pos

    def read(self, n=-1):
        end = self.size if n < 0 else min(self.pos + n, self.size)
        out = b""
        while self.pos < end:
            b = self.pos // self.BLOCK
            if b not in self.blocks:
                rng = f"bytes={b * self.BLOCK}-{min((b + 1) * self.BLOCK, self.size) - 1}"
                req = urllib.request.Request(self.url, headers={"Range": rng})
                self.blocks[b] = urllib.request.urlopen(req, timeout=60).read()
            start = self.pos - b * self.BLOCK
            part = self.blocks[b][start : start + end - self.pos]
            out += part
            self.pos += len(part)
        return out

    def readinto(self, buf):
        data = self.read(len(buf))
        buf[: len(data)] = data
        return len(data)


def load_hrsl():
    """lng, lat, people for every populated 30 m pixel."""
    cached = CACHE / "hrsl.npy"
    if not cached.exists():
        f = HttpFile(HRSL_URL)
        page = tifffile.TiffFile(f).pages[0]
        d = page.tags["ModelPixelScaleTag"].value[0]
        x0, y0 = page.tags["ModelTiepointTag"].value[3:5]
        tw, th = page.tilewidth, page.tilelength
        across = -(-page.imagewidth // tw)
        rows = []
        for ty in range(int((y0 - NORTH) / d) // th, int((y0 - SOUTH) / d) // th + 1):
            for tx in range(int((WEST - x0) / d) // tw, int((EAST - x0) / d) // tw + 1):
                i = ty * across + tx
                if not page.databytecounts[i]:
                    continue
                f.seek(page.dataoffsets[i])
                tile = page.decode(f.read(page.databytecounts[i]), i)[0].squeeze()
                r, c = np.nonzero(np.nan_to_num(tile) > 0)
                rows.append(
                    np.c_[x0 + (tx * tw + c + 0.5) * d, y0 - (ty * th + r + 0.5) * d, tile[r, c]]
                )
        np.save(cached, np.concatenate(rows))
    return np.load(cached)


def load_buildings():
    """lng, lat, roof area for every detected building."""
    cached = CACHE / "buildings.npy"
    if not cached.exists():
        raw = gzip.GzipFile(fileobj=urllib.request.urlopen(BUILDINGS_URL, timeout=120))
        rows = []
        reader = csv.reader(io.TextIOWrapper(raw, encoding="utf8"))
        next(reader)
        for r in reader:
            lat, lng = float(r[0]), float(r[1])
            if SOUTH <= lat <= NORTH and WEST <= lng <= EAST:
                rows.append((lng, lat, float(r[2])))
        np.save(cached, np.array(rows))
    return np.load(cached)


def load_outlines():
    cached = CACHE / "outlines.json"
    if not cached.exists():
        with urllib.request.urlopen(OUTLINES_URL, timeout=300) as r:
            z = zipfile.ZipFile(io.BytesIO(r.read()))
        found = {}
        for name, m in MUNICIPALITIES.items():
            path = f"geojson/municities/hires/bgysubmuns-municity-{m['psgc']}.0.1.json"
            found[name] = json.loads(z.read(path))["features"]
        cached.write_text(json.dumps(found), encoding="utf8")
    return json.loads(cached.read_text(encoding="utf8"))


def slug(name):
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", plain.lower()).strip("-")


def round_to_total(values, total):
    """Whole numbers that keep the proportions and add up exactly (largest remainder)."""
    exact = values / values.sum() * total
    whole = np.floor(exact).astype(int)
    short = total - whole.sum()
    whole[np.argsort(exact - whole)[::-1][:short]] += 1
    return whole


def main(variant):
    CACHE.mkdir(parents=True, exist_ok=True)
    outlines = load_outlines()

    w, h = round((EAST - WEST) / FINE), round((NORTH - SOUTH) / FINE)
    img = Image.new("I", (w, h), 0)
    draw = ImageDraw.Draw(img)
    barangays = []
    for muni, m in MUNICIPALITIES.items():
        assert sum(m["barangays"].values()) == m["total"], muni
        assert {f["properties"]["adm4_en"] for f in outlines[muni]} == set(m["barangays"]), muni
        for f in sorted(outlines[muni], key=lambda f: f["properties"]["adm4_en"]):
            name = f["properties"]["adm4_en"]
            barangays.append({"name": name, "municipality": muni, "people": m["barangays"][name]})
            g = f["geometry"]
            for poly in [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]:
                for k, ring in enumerate(poly):
                    pts = [((x - WEST) / FINE, (NORTH - y) / FINE) for x, y, *_ in ring]
                    draw.polygon(pts, fill=len(barangays) if k == 0 else 0)
    ids = np.array(img)

    cw, ch = round((EAST - WEST) / CELL), round((NORTH - SOUTH) / CELL)
    per = round(CELL / FINE)

    def bin_points(pts, weights, index):
        """Sum weights into cells, for the points inside one barangay."""
        c = ((pts[:, 0] - WEST) / FINE).astype(int)
        r = ((NORTH - pts[:, 1]) / FINE).astype(int)
        ok = (c >= 0) & (c < w) & (r >= 0) & (r < h)
        ok[ok] = ids[r[ok], c[ok]] == index
        return np.bincount(r[ok] // per * cw + c[ok] // per, weights[ok], minlength=cw * ch)

    hrsl, buildings = load_hrsl(), load_buildings()
    roof = np.minimum(buildings[:, 2], MAX_ROOF_M2)

    cells = []
    for i, b in enumerate(barangays):
        a = bin_points(hrsl, hrsl[:, 2], i + 1)
        o = bin_points(buildings, roof, i + 1)
        assert a.sum() > 0 and o.sum() > 0, b["name"]
        share = {"blend": a / a.sum() / 2 + o / o.sum() / 2, "hrsl": a / a.sum(), "buildings": o / o.sum()}
        share = share[variant]
        people = round_to_total(share, b["people"])
        # The pin goes on the densest part of the barangay, where its main settlement is
        smooth = gaussian_filter(share.reshape(ch, cw), 2.5) * (people.reshape(ch, cw) > 0)
        r, c = np.unravel_index(smooth.argmax(), smooth.shape)
        b.update(
            id=slug(b["name"]),
            lng=round(WEST + (c + 0.5) * CELL, 5),
            lat=round(NORTH - (r + 0.5) * CELL, 5),
        )
        for k in np.nonzero(people)[0]:
            cells += [int(k % cw), int(k // cw), i, int(people[k])]

    assert len({b["id"] for b in barangays}) == len(barangays)
    assert sum(cells[3::4]) == sum(m["total"] for m in MUNICIPALITIES.values())
    keys = ("id", "name", "municipality", "lng", "lat", "people")
    doc = {
        "census": "PSA 2020 Census of Population and Housing",
        "origin": [WEST, NORTH],
        "cellDeg": CELL,
        "barangays": [{k: b[k] for k in keys} for b in barangays],
        "cells": cells,
    }
    out = OUT if variant == "blend" else CACHE / f"variant-{variant}.json"
    out.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf8")
    print(f"{out}: {len(barangays)} barangays, {len(cells) // 4} cells, {out.stat().st_size / 1024:.0f} KB")


if __name__ == "__main__":
    # The two maps on their own show how much the placement matters (written to the cache folder)
    for variant in ("blend", "hrsl", "buildings"):
        main(variant)
