"""
Pre-bake compact single-file binary DEM grids (.bdem) from public/data/dem-pack
so the browser loads the exact regional (2048x2048) and visual (2600x2150) elevation
grids in 1 HTTP request (~20ms) instead of 190 PNG requests + 10M-pixel JS resampling (~2500ms).

Format (.bdem v1, 64-byte header + deflate-raw payload):
  0..4   : b"BDEM"
  4..6   : uint16 version (1)
  6..8   : uint16 flags (1 = row-delta uint16 + deflate-raw)
  8..12  : uint32 width
  12..16 : uint32 height
  16..20 : uint32 zoom
  20..52 : 4x float64 (minLng, minLat, maxLng, maxLat)
  52..64 : 3x float32 (minElevationM, maxElevationM, scale)
  64..   : deflate-raw compressed uint16 little-endian row-deltas

Matches src/rf/demLoader.ts bilinear resampling + carveKnownWaterways exactly.
"""
import heapq
import json
import math
import os
import struct
import time
import zlib
from collections import defaultdict
from pathlib import Path
import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
DEM_PACK_DIR = REPO_ROOT / "public" / "data" / "dem-pack"
OUT_DIR = REPO_ROOT / "public" / "data"

BURIAS_REGIONAL_BOUNDS = (122.64, 12.78, 123.34, 13.54)
BURIAS_HIRES_BOUNDS = (122.88, 12.82, 123.30, 13.22)
RF_COVERAGE_BOUNDS = (122.74, 12.82, 123.32, 13.30)

KNOWN_WATERWAYS = [
    {
        "name": "Pinamasingan lagoon channel",
        "path": [
            (123.0339, 13.1057),
            (123.039, 13.1103),
            (123.0411, 13.1133),
            (123.0422, 13.116),
            (123.0436, 13.119),
            (123.0451, 13.1209),
            (123.0469, 13.1225),
            (123.049, 13.1236),
            (123.0516, 13.1244),
        ],
        "corridorM": 400.0,
        "widthM": 180.0,
    }
]


def lng_to_tile_x(lng: np.ndarray, z: int) -> np.ndarray:
    return ((lng + 180.0) / 360.0) * (1 << z)


def lat_to_tile_y(lat: np.ndarray, z: int) -> np.ndarray:
    rad = np.deg2rad(lat)
    return ((1.0 - np.log(np.tan(rad) + 1.0 / np.cos(rad)) / math.pi) / 2.0) * (1 << z)


def load_zoom_mosaic(bounds, z: int):
    min_lng, min_lat, max_lng, max_lat = bounds
    x_min = math.floor(float(lng_to_tile_x(np.array(min_lng), z)))
    x_max = math.floor(float(lng_to_tile_x(np.array(max_lng), z)))
    y_min = math.floor(float(lat_to_tile_y(np.array(max_lat), z)))
    y_max = math.floor(float(lat_to_tile_y(np.array(min_lat), z)))

    nx = x_max - x_min + 1
    ny = y_max - y_min + 1
    mosaic = np.full((ny * 256, nx * 256), np.nan, dtype=np.float32)

    count = 0
    for tx in range(x_min, x_max + 1):
        for ty in range(y_min, y_max + 1):
            p = DEM_PACK_DIR / str(z) / str(tx) / f"{ty}.png"
            if not p.exists():
                continue
            arr = np.asarray(Image.open(p).convert("RGB"), dtype=np.float32)
            h = arr[:, :, 0] * 256.0 + arr[:, :, 1] + arr[:, :, 2] / 256.0 - 32768.0
            h = np.where((h < 0.0) | (h > 3500.0), 0.0, h)
            oy = (ty - y_min) * 256
            ox = (tx - x_min) * 256
            mosaic[oy : oy + 256, ox : ox + 256] = h
            count += 1

    print(f"  Loaded z={z}: {count} tiles ({nx}x{ny})")
    return mosaic, x_min, y_min


def sample_mosaic_bilinear(mosaic: np.ndarray, x_min: int, y_min: int, z: int, lngs: np.ndarray, lats: np.ndarray):
    """Exact match to sampleTilePyramidBilinear in src/rf/demLoader.ts."""
    mh, mw = mosaic.shape
    gx = lng_to_tile_x(lngs, z) * 256.0 - 0.5 - x_min * 256.0
    gy = lat_to_tile_y(lats, z) * 256.0 - 0.5 - y_min * 256.0

    x0 = np.floor(gx).astype(np.int32)
    y0 = np.floor(gy).astype(np.int32)
    fx = (gx - x0).astype(np.float32)[None, :]  # (1, W)
    fy = (gy - y0).astype(np.float32)[:, None]  # (H, 1)

    x1 = x0 + 1
    y1 = y0 + 1

    def read(xi, yi):
        valid_x = (xi >= 0) & (xi < mw)
        valid_y = (yi >= 0) & (yi < mh)
        xc = np.clip(xi, 0, mw - 1)
        yc = np.clip(yi, 0, mh - 1)
        vals = mosaic[np.ix_(yc, xc)]
        mask = valid_y[:, None] & valid_x[None, :]
        return np.where(mask, vals, np.nan)

    h00 = read(x0, y0)
    h10 = read(x1, y0)
    h01 = read(x0, y1)
    h11 = read(x1, y1)

    h10 = np.where(np.isnan(h10), h00, h10)
    h01 = np.where(np.isnan(h01), h00, h01)
    h11 = np.where(np.isnan(h11), h10, h11)

    top = h00 + (h10 - h00) * fx
    bot = h01 + (h11 - h01) * fx
    return top + (bot - top) * fy


def carve_known_waterways(elev: np.ndarray, bounds):
    """Exact match to carveKnownWaterways in src/rf/demLoader.ts."""
    h_grid, w_grid = elev.shape
    min_lng, min_lat, max_lng, max_lat = bounds
    lng_span = max_lng - min_lng
    lat_span = max_lat - min_lat
    m_per_deg_lat = 111320.0
    lowered = 0

    for ww in KNOWN_WATERWAYS:
        pts_geo = ww["path"]
        mid_lat = sum(p[1] for p in pts_geo) / len(pts_geo)
        m_per_deg_lng = m_per_deg_lat * math.cos(math.radians(mid_lat))
        cell_w = (lng_span / (w_grid - 1)) * m_per_deg_lng
        cell_h = (lat_span / (h_grid - 1)) * m_per_deg_lat

        pts = [
            (
                ((lng - min_lng) / lng_span) * (w_grid - 1),
                ((max_lat - lat) / lat_span) * (h_grid - 1),
            )
            for lng, lat in pts_geo
        ]
        if any(x < 0 or y < 0 or x > w_grid - 1 or y > h_grid - 1 for x, y in pts):
            continue

        pad = ww["corridorM"] / min(cell_w, cell_h) + 2
        x0 = max(0, math.floor(min(p[0] for p in pts) - pad))
        x1 = min(w_grid - 1, math.ceil(max(p[0] for p in pts) + pad))
        y0 = max(0, math.floor(min(p[1] for p in pts) - pad))
        y1 = min(h_grid - 1, math.ceil(max(p[1] for p in pts) + pad))
        bw = x1 - x0 + 1
        bh = y1 - y0 + 1

        xs = (np.arange(bw, dtype=np.float64) + x0) * cell_w
        ys = (np.arange(bh, dtype=np.float64) + y0) * cell_h
        px, py = np.meshgrid(xs, ys)
        best = np.full((bh, bw), np.inf, dtype=np.float64)
        for k in range(len(pts) - 1):
            ax, ay = pts[k][0] * cell_w, pts[k][1] * cell_h
            bx, by = pts[k + 1][0] * cell_w, pts[k + 1][1] * cell_h
            dx, dy = bx - ax, by - ay
            denom = dx * dx + dy * dy or 1.0
            t = np.clip(((px - ax) * dx + (py - ay) * dy) / denom, 0.0, 1.0)
            dist = np.hypot(px - (ax + t * dx), py - (ay + t * dy))
            best = np.minimum(best, dist)
        in_corridor = best <= ww["corridorM"]

        sx, sy = pts[0]
        ex, ey = pts[-1]
        start = round(sy - y0) * bw + round(sx - x0)
        goal = round(ey - y0) * bw + round(ex - x0)

        cost = [math.inf] * (bw * bh)
        prev = [-1] * (bw * bh)
        done = bytearray(bw * bh)
        cost[start] = 0.0
        heap = [(0.0, start)]

        while heap:
            c, i = heapq.heappop(heap)
            if done[i]:
                continue
            done[i] = 1
            if i == goal:
                break
            cx = i % bw
            cy = i // bw
            for dy in (-1, 0, 1):
                ny = cy + dy
                if ny < 0 or ny >= bh:
                    continue
                for dx in (-1, 0, 1):
                    if dx == 0 and dy == 0:
                        continue
                    nx = cx + dx
                    if nx < 0 or nx >= bw:
                        continue
                    j = ny * bw + nx
                    if not in_corridor[ny, nx] or done[j]:
                        continue
                    hv = max(0.0, float(elev[ny + y0, nx + x0]))
                    step = math.hypot(dx * cell_w, dy * cell_h) * (1.0 + 4.0 * hv)
                    nc = c + step
                    if nc < cost[j]:
                        cost[j] = nc
                        prev[j] = i
                        heapq.heappush(heap, (nc, j))

        if prev[goal] < 0 and goal != start:
            continue

        half_w = ww["widthM"] / 2.0
        rx = math.ceil(half_w / cell_w)
        ry = math.ceil(half_w / cell_h)
        i = goal
        while i >= 0:
            cx = i % bw
            cy = i // bw
            for dy in range(-ry, ry + 1):
                for dx in range(-rx, rx + 1):
                    if math.hypot(dx * cell_w, dy * cell_h) > half_w:
                        continue
                    gx = cx + dx + x0
                    gy = cy + dy + y0
                    if 0 <= gx < w_grid and 0 <= gy < h_grid:
                        if elev[gy, gx] > 0.0:
                            elev[gy, gx] = 0.0
                            lowered += 1
            if i == start:
                break
            i = prev[i]

    return lowered


def build_grid(bounds, width: int, height: int, base_mosaic, hi_mosaic):
    min_lng, min_lat, max_lng, max_lat = bounds
    lngs = np.linspace(min_lng, max_lng, width, dtype=np.float64)
    lats = np.linspace(max_lat, min_lat, height, dtype=np.float64)

    base = sample_mosaic_bilinear(*base_mosaic, 12, lngs, lats)
    base = np.where(np.isnan(base), 0.0, base)

    hi = sample_mosaic_bilinear(*hi_mosaic, 13, lngs, lats)
    hi_min_lng, hi_min_lat, hi_max_lng, hi_max_lat = BURIAS_HIRES_BOUNDS
    in_hi = (
        (lngs >= hi_min_lng)[None, :]
        & (lngs <= hi_max_lng)[None, :]
        & (lats >= hi_min_lat)[:, None]
        & (lats <= hi_max_lat)[:, None]
        & (~np.isnan(hi))
    )
    elev = np.where(in_hi, hi, base).astype(np.float32)
    lowered = carve_known_waterways(elev, bounds)
    print(f"  Carved waterways: {lowered} cells lowered | min={elev.min():.2f}m max={elev.max():.2f}m")
    return elev


def write_bdem(out_path: Path, elev: np.ndarray, bounds, zoom: int):
    h, w = elev.shape
    min_e = float(elev.min())
    max_e = float(elev.max())
    # Keep min_e = 0.0 so exact 0.0 sea-level stays exactly 0 in uint16!
    if min_e > 0.0:
        min_e = 0.0
    scale = (max_e - min_e) / 65535.0 if max_e > min_e else 1.0
    q = np.clip(np.rint((elev - min_e) / scale), 0, 65535).astype(np.uint16)

    # Row-wise delta coding mod 65536 (high compression ratio, trivial O(N) decode)
    deltas = np.empty_like(q)
    deltas[:, 0] = q[:, 0]
    deltas[:, 1:] = (q[:, 1:] - q[:, :-1]) & 0xFFFF

    compressor = zlib.compressobj(level=9, wbits=-15)  # raw deflate (deflate-raw)
    compressed = compressor.compress(deltas.astype("<u2").tobytes()) + compressor.flush()

    min_lng, min_lat, max_lng, max_lat = bounds
    header = struct.pack(
        "<4sHHIII4d3f",
        b"BDEM",
        1,  # version
        1,  # flags: row-delta uint16 + deflate-raw
        w,
        h,
        zoom,
        min_lng,
        min_lat,
        max_lng,
        max_lat,
        min_e,
        max_e,
        scale,
    )
    assert len(header) == 64, f"Expected 64-byte header, got {len(header)}"
    out_path.write_bytes(header + compressed)
    raw_mb = (w * h * 4) / (1024 * 1024)
    comp_kb = (len(header) + len(compressed)) / 1024
    # Verify max quantization error
    recon = min_e + q.astype(np.float32) * scale
    max_err = float(np.max(np.abs(recon - elev)))
    print(f"  Wrote {out_path.name}: {w}x{h} ({raw_mb:.1f} MB float32 -> {comp_kb:.1f} KB .bdem, max err {max_err:.4f} m)")


def binomial_blur_2d(src: np.ndarray, passes: int) -> np.ndarray:
    a = src.astype(np.float32, copy=True)
    for _ in range(passes):
        left = np.concatenate([a[:, :1], a[:, :-1]], axis=1)
        right = np.concatenate([a[:, 1:], a[:, -1:]], axis=1)
        b = (left + 2.0 * a + right) * 0.25
        up = np.concatenate([b[:1, :], b[:-1, :]], axis=0)
        dn = np.concatenate([b[1:, :], b[-1:, :]], axis=0)
        a = (up + 2.0 * b + dn) * 0.25
    return a


def stitch_segments(segments):
    """Chain contiguous marching-squares 2-point segments into continuous polylines."""
    def key(pt):
        return (round(pt[0] * 1e5), round(pt[1] * 1e5))

    adj = defaultdict(list)
    for idx, (a, b) in enumerate(segments):
        ka, kb = key(a), key(b)
        if ka == kb:
            continue
        adj[ka].append((idx, kb, a, b))
        adj[kb].append((idx, ka, b, a))

    used = bytearray(len(segments))
    polylines = []

    for idx, (a, b) in enumerate(segments):
        if used[idx]:
            continue
        ka, kb = key(a), key(b)
        if ka == kb:
            used[idx] = 1
            continue
        used[idx] = 1
        line = [a, b]

        # Extend forward
        cur_k = kb
        while True:
            nxt = None
            for e_idx, other_k, p0, p1 in adj[cur_k]:
                if not used[e_idx]:
                    used[e_idx] = 1
                    nxt = (other_k, p1)
                    break
            if nxt is None:
                break
            cur_k, pt = nxt
            line.append(pt)

        # Extend backward
        cur_k = ka
        prefix = []
        while True:
            nxt = None
            for e_idx, other_k, p0, p1 in adj[cur_k]:
                if not used[e_idx]:
                    used[e_idx] = 1
                    nxt = (other_k, p1)
                    break
            if nxt is None:
                break
            cur_k, pt = nxt
            prefix.append(pt)

        if prefix:
            prefix.reverse()
            line = prefix + line

        polylines.append([[round(p[0], 5), round(p[1], 5)] for p in line])

    return polylines


def build_contours_geojson(vis_elev: np.ndarray, bounds, cols: int = 860, rows: int = 712):
    """Exact match to buildTopographicContours in src/map/terrainVisuals.ts, with polyline stitching."""
    vh, vw = vis_elev.shape
    min_lng, min_lat, max_lng, max_lat = bounds

    # Bilinear resample vis_elev onto (rows, cols) matching sampleDemElevation
    us = np.linspace(0.0, vw - 1.0, cols)
    vs = np.linspace(0.0, vh - 1.0, rows)
    x0 = np.floor(us).astype(np.int32)
    y0 = np.floor(vs).astype(np.int32)
    x1 = np.minimum(vw - 1, x0 + 1)
    y1 = np.minimum(vh - 1, y0 + 1)
    fx = (us - x0).astype(np.float32)[None, :]
    fy = (vs - y0).astype(np.float32)[:, None]

    h00 = vis_elev[np.ix_(y0, x0)]
    h10 = vis_elev[np.ix_(y0, x1)]
    h01 = vis_elev[np.ix_(y1, x0)]
    h11 = vis_elev[np.ix_(y1, x1)]
    raw_grid = (h00 + (h10 - h00) * fx) * (1.0 - fy) + (h01 + (h11 - h01) * fx) * fy
    grid = binomial_blur_2d(raw_grid, 2)

    max_elev = float(grid.max())
    levels = [(1.5, "coast")]
    top = min(math.ceil(max_elev / 25.0) * 25, 600)
    for e in range(25, top + 1, 25):
        levels.append((float(e), "major" if e % 100 == 0 else "minor"))

    d_lng = (max_lng - min_lng) / (cols - 1)
    d_lat = (max_lat - min_lat) / (rows - 1)

    table = {
        1: ((3, 2),),
        2: ((2, 1),),
        3: ((3, 1),),
        4: ((0, 1),),
        5: ((3, 0), (2, 1)),
        6: ((0, 2),),
        7: ((3, 0),),
        8: ((0, 3),),
        9: ((0, 2),),
        10: ((0, 1), (3, 2)),
        11: ((0, 1),),
        12: ((1, 3),),
        13: ((1, 2),),
        14: ((2, 3),),
    }

    features = []
    total_raw_segs = 0
    total_stitched = 0

    for iso, kind in levels:
        src = raw_grid if kind == "coast" else grid
        tl = src[:-1, :-1]
        tr = src[:-1, 1:]
        br = src[1:, 1:]
        bl = src[1:, :-1]
        mask = (
            ((tl >= iso).astype(np.uint8) << 3)
            | ((tr >= iso).astype(np.uint8) << 2)
            | ((br >= iso).astype(np.uint8) << 1)
            | (bl >= iso).astype(np.uint8)
        )
        rs, cs = np.nonzero((mask > 0) & (mask < 15))
        if len(rs) == 0:
            continue

        segments = []
        for r, c in zip(rs.tolist(), cs.tolist()):
            m = int(mask[r, c])
            v_tl = float(tl[r, c])
            v_tr = float(tr[r, c])
            v_br = float(br[r, c])
            v_bl = float(bl[r, c])

            def edge_pt(e):
                if e == 0:
                    x1_, y1_, v1_, x2_, y2_, v2_ = c, r, v_tl, c + 1, r, v_tr
                elif e == 1:
                    x1_, y1_, v1_, x2_, y2_, v2_ = c + 1, r, v_tr, c + 1, r + 1, v_br
                elif e == 2:
                    x1_, y1_, v1_, x2_, y2_, v2_ = c + 1, r + 1, v_br, c, r + 1, v_bl
                else:
                    x1_, y1_, v1_, x2_, y2_, v2_ = c, r + 1, v_bl, c, r, v_tl
                denom = v2_ - v1_
                t = 0.5 if abs(denom) < 1e-6 else max(0.0, min(1.0, (iso - v1_) / denom))
                return (min_lng + (x1_ + (x2_ - x1_) * t) * d_lng, max_lat - (y1_ + (y2_ - y1_) * t) * d_lat)

            for ea, eb in table[m]:
                segments.append((edge_pt(ea), edge_pt(eb)))

        total_raw_segs += len(segments)
        stitched = stitch_segments(segments)
        total_stitched += len(stitched)

        features.append({
            "type": "Feature",
            "geometry": {"type": "MultiLineString", "coordinates": stitched},
            "properties": {"elevation": iso, "kind": kind, "label": f"{int(iso)} m" if kind == "major" else ""},
        })

    # Summits: true local maxima above 160 m within ~1 km (deduplicated within peak_radius)
    peak_radius = max(6, round(cols / 60))
    candidates = []
    for r in range(peak_radius, rows - peak_radius):
        row_vals = grid[r]
        for c in range(peak_radius, cols - peak_radius):
            hv = float(row_vals[c])
            if hv < 160.0:
                continue
            window = grid[r - peak_radius : r + peak_radius + 1, c - peak_radius : c + peak_radius + 1]
            if float(window.max()) <= hv:
                candidates.append((hv, r, c))
    candidates.sort(reverse=True)
    accepted = []
    for hv, r, c in candidates:
        if any((r - ar) ** 2 + (c - ac) ** 2 < peak_radius ** 2 for _, ar, ac in accepted):
            continue
        accepted.append((hv, r, c))
        features.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [round(min_lng + c * d_lng, 5), round(max_lat - r * d_lat, 5)]},
            "properties": {"elevation": round(hv), "kind": "peak-label", "label": f"\u25b2 {round(hv)} m"},
        })

    fc = {"type": "FeatureCollection", "features": features}
    out_path = OUT_DIR / "burias-contours.json"
    out_path.write_text(json.dumps(fc, separators=(",", ":")), encoding="utf-8")
    kb = out_path.stat().st_size / 1024
    print(f"  Wrote {out_path.name}: {total_raw_segs} segs -> {total_stitched} stitched polylines ({kb:.1f} KB)")


def main():
    t0 = time.perf_counter()
    print("Building compact binary DEM packs & stitched contours from public/data/dem-pack...")
    base_mosaic = load_zoom_mosaic(BURIAS_REGIONAL_BOUNDS, 12)
    hi_mosaic = load_zoom_mosaic(BURIAS_HIRES_BOUNDS, 13)

    print("1) Regional DEM (2048x2048)...")
    reg_elev = build_grid(BURIAS_REGIONAL_BOUNDS, 2048, 2048, base_mosaic, hi_mosaic)
    write_bdem(OUT_DIR / "burias-dem-regional.bdem", reg_elev, BURIAS_REGIONAL_BOUNDS, 13)

    print("2) Visual DEM (2600x2150)...")
    vis_elev = build_grid(RF_COVERAGE_BOUNDS, 2600, 2150, base_mosaic, hi_mosaic)
    write_bdem(OUT_DIR / "burias-dem-visual.bdem", vis_elev, RF_COVERAGE_BOUNDS, 13)

    print("3) Stitched Topographic Contours (860x712)...")
    build_contours_geojson(vis_elev, RF_COVERAGE_BOUNDS, 860, 712)

    print(f"Done in {time.perf_counter() - t0:.2f}s!")


if __name__ == "__main__":
    main()
