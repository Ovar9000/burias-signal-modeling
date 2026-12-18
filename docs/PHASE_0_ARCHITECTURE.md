# Phase 0: Research Summary & Technical Architecture Plan
## Burias Island 3D Cellular & RF Signal Tower Simulator (San Pascual & Claveria, Masbate)

---

## 1. Real-World RF Reference Systems Benchmark

Production RF planning tools separate **spatial terrain ingestion**, **point-to-area / point-to-point propagation physics**, and **link-budget visualization**:

| Reference System | Propagation Core | Terrain & Curvature Handling | Backhaul / Fresnel Method | Key Takeaways for This Simulator |
|---|---|---|---|---|
| **Radio Mobile (VE2DBE)** | Irregular Terrain Model (ITM / Longley-Rice) | SRTM/DTED elevation grids; effective Earth radius $k \cdot R_e$ with $k = 4/3$ | Point-to-point radio link tool with $F_1$ and $0.6 F_1$ clearance checks | Gold-standard open-data validation reference; proves SRTM ~30 m DEM + effective Earth bulge produces actionable island planning. |
| **SPLAT! (KD2BD)** | ITM / ITWOM + Line-of-Sight ray profiles | Bare-earth SRTM-3 / SRTM-1 tiles; diffraction over knife edges along radials | Terrain profile + Earth curvature + Fresnel zone clearance overlay | Radial terrain raymarching maps cleanly onto GPU parallel threads (1 pixel = 1 radial march from TX). |
| **CloudRF** | ITM, ITU-R P.1812, Hata, COST-231, Knife-Edge (Deygout/Bullington) | GPU-accelerated raster propagation over Copernicus/SRTM + clutter layers | Multi-site composite coverage (max serving RSRP / linear-mW sum) | Demonstrates real-time interactive coverage using GPU compute, tropical rain fade, and clutter presets. |
| **Ubiquiti ISP Design Center** | FSPL + terrain occlusion + Fresnel clearance + rain attenuation | Elevation profiles with automatic dish height recommendation & MCS throughput | Interactive 3D PtP / PtMP link planner with green/amber/red $F_1$ clearance | Best-in-class UX benchmark for non-technical stakeholders (instant drag feedback + clear clearance pass/fail). |

---

## 2. Target Tech Stack Validation (Pinned Versions & Trade-Offs)

| Layer | Pinned Package & Version | Role | Justification & Trade-Offs |
|---|---|---|---|
| **App Shell & State** | `vite@8.4.4`, `react@19.3.1`, `react-dom@19.3.1`, `typescript@5.9.3`, `zustand@5.1.0` | SPA shell + transient drag state | Zero-backend static bundle runnable off USB/localhost (`vite preview` or static server). Zustand transient refs (`getState()` / `subscribe`) allow 60 fps dragging of towers and sector azimuths without triggering React reconciliation loops. |
| **3D Geospatial Engine** | `maplibre-gl@6.22.0`, `pmtiles@4.5.0` | 3D terrain, satellite draping, vector labels, multi-scale zoom (300 km → barangay) | MapLibre v6 is ESM-only and WebGL2-native (WebGL1 dropped), providing logarithmic depth buffer precision and floating-origin Mercator rendering with zero jitter from regional 300 km views down to 20 m tower lots. `pmtiles` supports single-file offline map archives. |
| **3D Towers, Lobes & Fresnel** | `three@0.187.0` (`@types/three@0.187.0`) | Custom WebGL layer synced to MapLibre camera projection | Renders lattice masts/monopoles/guyed masts (`InstancedMesh`), tiltable sector panels, translucent 3D directional gain shells, and curved-Earth First Fresnel Zone (`F1`) ellipsoids using MapLibre's `CustomLayerInterface` and Mercator-meter coordinates. |
| **RF Physics Compute Engine** | Isolated offscreen **WebGPU Compute Shader (WGSL)** + **WebGL2 Fragment Shader (GLSL ES 3.00)** fallback | Parallel DEM raymarching for FSPL, Hata/COST-231/ITU-R P.1812-style terrain loss, ITU-R P.526 knife-edge diffraction, 3D antenna gain, ITU-R P.530 rain fade | WebGPU executes the propagation grid asynchronously in an offscreen compute pass without stalling MapLibre's WebGL2 context. Automatic WebGL2 fragment shader fallback guarantees identical math and visual parity on Intel Macs, Linux, or browsers without WebGPU enabled. Coarse pass (128×128) during drag; full-res pass (384×384) on release. |
| **UI & 2D Elevation Profile** | `tailwindcss@4.3.5`, `@tailwindcss/vite@4.3.5`, `lucide-react@1.94.0` | Dark-glass HUD + 60 fps 2D terrain/bulge/Fresnel profile chart | A small inline SVG (`src/components/PathProfile.tsx`) draws the ground, Earth bulge and $F_1$ zone of a beam with no chart library; paired with native `<dialog>` and accessible range inputs. |
| **Verification Suite** | `vitest@5.1.2` | Automated Golden Benchmark unit tests | Tests the exact TypeScript reference physics module shared with the GPU shader constants and the in-app Verification Drawer. |

---

## 3. RF Math Formulation & Units Plan

All internal physics calculations enforce strict SI / RF unit conventions:
- **Speed of light:** $c = 299\,792\,458\text{ m/s}$ (exact)
- **Mean Earth radius:** $R_e = 6\,371\,000\text{ m}$ ($6371\text{ km}$), standard atmospheric refraction $k = 4/3$ (adjustable $0.67 \le k \le 3.0$ for tropical over-water sub-refraction/ducting across Burias Pass).
- **Free-Space Path Loss (dB):**
  $$\text{FSPL}(d, f) = 20\log_{10}\!\left(\frac{4\pi d f}{c}\right) = 20\log_{10}(d_{\text{km}}) + 20\log_{10}(f_{\text{MHz}}) + 32.4478$$
- **Earth Curvature Bulge (m)** at point $(d_1, d_2)$ along path $d = d_1 + d_2$:
  $$h_{\text{bulge}}(d_1, d_2) = \frac{d_1 \cdot d_2}{2 \cdot k \cdot R_e}$$
- **First Fresnel Zone Radius (m):**
  $$r_1(d_1, d_2) = \sqrt{\frac{\lambda \cdot d_1 \cdot d_2}{d_1 + d_2}}, \qquad \lambda = \frac{c}{f_{\text{Hz}}}$$
- **Knife-Edge Diffraction Loss (ITU-R P.526-15, dB):**
  $$v = h \sqrt{\frac{2(d_1 + d_2)}{\lambda d_1 d_2}}, \qquad J(v) = \begin{cases} 6.9 + 20\log_{10}\!\left(\sqrt{(v - 0.1)^2 + 1} + v - 0.1\right), & v > -0.78 \\ 0, & v \le -0.78 \end{cases}$$
  At grazing incidence ($v = 0$), $J(0) = 6.03\text{ dB}$ (within $0.01\text{ dB}$ of exact Fresnel integral $6.02\text{ dB}$). Multi-ridge terrain uses Bullington/Deygout dominant-edge reduction along the raymarched DEM profile.
- **Empirical Models:** Okumura-Hata (Rural/Open & Suburban, 150–1500 MHz), COST-231 Hata (1500–2000 MHz, extended gently for mid-band), and Terrain-Aware ITU-R P.1812-style (FSPL + terrain diffraction + clutter + rain).
- **Tropical Rain Fade (ITU-R P.530 / P.838):** $\gamma_R = k_R \cdot R^{\alpha_R}\text{ (dB/km)}$ scaled by effective path factor $r_{\text{eff}} = \frac{1}{1 + d_{\text{km}}/d_0(R)}$, selectable across Clear ($0\text{ mm/h}$), Tropical Shower ($25\text{ mm/h}$), Monsoon ($65\text{ mm/h}$), and Typhoon ($120\text{ mm/h}$).
- **3D Sector Antenna Roll-Off (3GPP TR 36.814 / ITU-R F.1336):**
  $$A_H(\Delta\phi) = -\min\!\left(12\left(\frac{\Delta\phi}{\phi_{3\text{dB}}}\right)^2, A_m\right), \quad A_V(\Delta\theta) = -\min\!\left(12\left(\frac{\Delta\theta - \theta_{\text{tilt}}}{\theta_{3\text{dB}}}\right)^2, \text{SLA}_v\right)$$
- **Multi-Sector / Multi-Tower Combination:** Serving RSRP uses `max` per pixel (standard cellular best-server map); composite total power mode sums in **linear milliwatts** ($P_{\text{mW}} = 10^{P_{\text{dBm}}/10}$, $P_{\text{total,dBm}} = 10\log_{10}(\sum P_{\text{mW}})$) — never linear dBm addition.

---

## 4. Data Pipeline Strategy (Zero-Cost, Offline-Ready)

1. **DEM Elevation Tiles (`scripts/fetch_burias_dem_pack.py`):**
   - Primary source: AWS Open Data Mapzen Terrarium tiles (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`), decoded via $h_{\text{m}} = (R \cdot 256 + G + B / 256) - 32768$.
   - Offline pack: Pre-downloads zoom `z=10` and `z=11` PNG tiles covering Burias Island (`12.70°–13.60° N, 122.60°–123.50° E`) including Balatan, Pasacao, and San Andres mainland donor ridges into `public/data/dem-pack/`. Runtime loader checks `/data/dem-pack/{z}/{x}/{y}.png` first, falling back to live AWS S3 when online.
2. **Existing Philippine Cell Towers within 300 km (`scripts/build_mcc515_towers.py`):**
   - Reproducible Python + DuckDB/CSV pipeline filtering OpenCelliD MCC `515` (Globe `02`/`01`, Smart `03`/`05`, DITO `66`) using Haversine distance $\le 300\text{ km}$ from San Pascual (`13.1267° N, 122.9821° E`), exporting compact GeoJSON (`public/data/mcc515_300km.geojson`) with carrier, radio tech (`2G/3G/4G/5G`), sample count, and `verification: "estimated" | "verified"`.
   - When run without a local OpenCelliD API download CSV, the script generates a spatially realistic regional dataset anchored to verified municipal population centers across Masbate, Camarines Sur, Albay, Sorsogon, Quezon, Marinduque, Mindoro, Romblon, Samar, Panay, and Metro Manila (explicitly badged `estimated` / synthetic placeholder until real OpenCelliD CSV or verified NTC/telco CSV/KML/GeoJSON is dropped into the in-app importer).
   - MapLibre GPU GeoJSON clustering (`cluster: true`) renders all towers smoothly at 300 km regional zoom and expands into carrier-colored radio-tech pins on Burias Island.

---

## 5. Phased Milestone Roadmap

- **Phase 1 — Foundation, Map/DEM & 300 km Tower Layer:** Vite + React 19 + MapLibre v6 3D terrain, offline DEM tile pack, 300 km MCC `515` tower pipeline + GPU clustering + filters + CSV/KML/GeoJSON importer + distance rings (`25/50/100/300 km`).
- **Phase 2 — RF Physics Engine & Automated Vitest Verification Suite:** Exact TypeScript propagation & backhaul math modules, WGSL WebGPU compute shader + WebGL2 fragment shader parity fallback, and passing Golden Benchmark unit tests.
- **Phase 3 — Interactive "Plop-a-Tower" Builder & 3D Three.js Layer:** Click-to-place/drag towers snapped to AMSL terrain, parametric mast/band/power/sector configurator, 3D Three.js masts, tiltable panels, and 3D radiation pattern lobes.
- **Phase 4 — Backhaul, Fresnel Planner & 2D Elevation Profile:** PtP microwave donor ridge auto-suggester (Balatan, San Andres, Pasacao, Claveria), multi-hop ridge repeater, LEO/Fiber comparison, 3D curved-Earth $F_1$ ellipsoid + LOS ray, and a live 2D cross-section (`PathProfile.tsx`). Revised 2026-12-18: the link planner now solves a full path for every tower (`src/rf/feedNetwork.ts`).
- **Phase 5 — LGU Presentation Mode, Study Drawer, Exports & QA Audit:** Engineer vs. LGU toggle, San Pascual + Claveria Barangay Coverage Scorecard, Before vs. After comparison, camera presets, PNG/Markdown/JSON/Printable PDF exports, `docs/RF_METHODOLOGY_AND_VERIFICATION.md`, in-app Methodology & Verification `<dialog>`, and independent multi-agent QA verification.
