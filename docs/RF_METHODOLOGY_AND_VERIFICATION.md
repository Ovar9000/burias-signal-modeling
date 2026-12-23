# RF Propagation Methodology & Verification Study
## Burias Island 3D Cellular & Microwave Tower Simulator — San Pascual & Claveria, Masbate

This document serves as both an **engineering audit** to detect silent shader/math bugs and a **technical appendix** for Local Government Unit (LGU) site-evaluation presentations. It is mirrored live inside the application under **Study & Verify**.

---

## 1. System Architecture & Data Provenance

### 1.1 Digital Elevation Model (DEM)
- **Primary Source:** AWS Open Data Mapzen Terrarium tiles (`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png`), composited from ~30 m bare-earth SRTM / Copernicus DEM datasets.
- **Decoding Formula:**
  $$h_{\text{AMSL}} = (R \times 256 + G + B / 256) - 32768\quad\text{[meters]}$$
  Ocean bathymetry values ($h < 0$) are clamped to $0\text{ m}$ MSL for terrestrial/coastal RF propagation.
- **Offline LGU Tile Pack:** Generated reproducibly via `python scripts/fetch_burias_dem_pack.py`, caching **131 real Terrarium PNG tiles** (`z = 10`, `z = 11` and `z = 12`, ~3.2 MB total) in `public/data/dem-pack/` covering all of Burias Island (San Pascual, Sombrero Island, Animasola Island, Claveria) and surrounding mainland donor ridges (Balatan, Pasacao, San Andres Quezon).
- **Solver Grid:** The coverage solver resamples the `z = 12` tiles (~38 m source pixels) into a `1536 × 1536` grid over the regional bounds, roughly 50 m per cell. (Earlier builds used `z = 11` at `512 × 512`, about 150 m per cell, which smoothed away many of the ridges between Poblacion and the interior barangays.)
- **Vertical Accuracy Caveat:** Bare-earth DEM elevations exclude coconut tree canopies (typically 10–22 m across interior Burias barangays like San Pedro, Mapanique, and Malaking Ilog) and concrete structures. Vegetation attenuation is therefore modeled explicitly via the **Coconut Canopy / Coastal Foliage Clutter** control.

### 1.2 Existing Towers Shown on the Map (300 km around San Pascual)
- **Source:** Communication towers that volunteers have mapped in **OpenStreetMap** (ODbL) within **300 km** of San Pascual (`13.1267° N, 122.9821° E`), reaching Metro Manila (~270 km NW), Mindoro, Panay, Samar, and all of Bicol/Quezon/Masbate. Masts tagged or named as radio, TV, cable or weather masts, and disused ones, are left out.
- **What the number means:** `public/data/regional-towers.geojson` holds **1,384** towers (data of 2026-12-22): 1,380 mapped ones and the 4 on Burias that the prediction uses. The operator is known for 235 of them. It is **not a full count**: many real towers are not mapped, and some of these may carry something other than phone signal. No public list gives the number of cell sites per town or province.
- **On Burias:** 3 towers in San Pascual, as counted by residents and seen on satellite photos (see 3.7), and 1 assumed in Claveria town. OpenStreetMap has none on the island. None has been confirmed by a survey.
- **Display only:** Only the 4 Burias towers (`src/data/existingTowers.ts`) enter the signal prediction.
- **Reproducible script:** `scripts/build_regional_towers.py` (`npm run data:towers`). It never fills gaps with made-up towers. Until December 2026 this file held 1,023 invented ones, placed at random around towns.
- **Own lists:** Viewers can add a **CSV, KML, or GeoJSON** file in the app (`src/map/towerImporter.ts`).

### 1.3 Parallel GPU RF Compute Architecture
- **Primary Engine:** Isolated offscreen **WebGPU Compute Shader** (`src/rf/shaders/rfCompute.wgsl`) raymarching the island elevation grid with about one terrain sample every 25 m along each tower-to-pixel path (16 to 280 samples at the default detail, see 3.6) without stalling MapLibre GL JS v6's 3D terrain rendering context.
- **Automatic Fallback:** Offscreen **WebGL2 Fragment Shader** (`src/rf/shaders/rfFallback.glsl.ts`) executing identical equations on the same sample grid (checked in-browser: mean difference 0.01 dB from WebGPU, 0.02 dB from the CPU reference) and encoding RSRP to 16-bit normalized channels for older laptops, Linux machines, and Intel Macs.
- **Interactive Responsiveness:** Coarse `192 × 192` GPU pass while dragging towers; full `1024 × 1024` solve on release.

---

## 2. Formula-to-Code Traceability Matrix

| Physical Model | Governing Equation | Exact Code Location | Input → Output Units |
|---|---|---|---|
| **Free-Space Path Loss (FSPL)** | $\text{FSPL} = 20\log_{10}\!\left(\frac{4\pi d f}{c}\right)$, $c = 299\,792\,458\text{ m/s}$ | `src/rf/propagation.ts :: calcFsplDb`<br>`src/rf/shaders/rfCompute.wgsl :: main`<br>`src/rf/shaders/rfFallback.glsl.ts :: main` | $d$ (`m`), $f$ (`MHz`) → `dB` |
| **Okumura-Hata (Rural / Open)** | $L_{\text{open}} = L_{\text{urban}} - 4.78(\log_{10} f)^2 + 18.33\log_{10} f - 40.94$ | `src/rf/propagation.ts :: calcOkumuraHataLossDb`<br>`src/rf/shaders/rfCompute.wgsl :: main` | $d$ (`km`), $f$ (`MHz`), $h_b, h_m$ (`m`) → `dB` |
| **COST-231 Hata (Mid-Band Rural)** | $L = 46.3 + 33.9\log_{10} f - 13.82\log_{10} h_b - a(h_m) + (44.9 - 6.55\log_{10} h_b)\log_{10} d - 8$ | `src/rf/propagation.ts :: calcCost231HataLossDb`<br>`src/rf/shaders/rfCompute.wgsl :: main` | $d$ (`km`), $f$ (`MHz`), $h_b, h_m$ (`m`) → `dB` |
| **RSRP per resource element** | $\text{RSRP} = P_{tx} - L_{feeder} + G_{ant} - 10\log_{10}(12\,N_{RB}) - L_{path}$; e.g. 20 MHz LTE: $N_{RB}=100$, offset $30.79\text{ dB}$. MIMO gain is not added (it raises throughput, not RSRP). | `src/rf/propagation.ts :: calcRsrpPerReOffsetDb`<br>`src/rf/gpuSolver.ts :: referenceSignalEirpDbm` | `dBm`, `MHz` → `dBm` per RE |
| **Terrain-aware empirical loss (default)** | $L = \max(\text{FSPL},\ L_{\text{Hata/COST-231, open area}})$ with $h_b$ = tower top AMSL − receiver ground AMSL (clamped 10–200 m), plus Deygout terrain diffraction below | `src/rf/propagation.ts :: calcTerrainEmpiricalLossDb`<br>`rfCompute.wgsl` / `rfFallback.glsl.ts` model 3 | $d$ (`km`), $f$ (`MHz`), $h_b, h_m$ (`m`) → `dB` |
| **Over-sea plane-earth loss** | $L = \max\!\left(\text{FSPL},\ 40\log_{10} d - 20\log_{10} h_t - 20\log_{10} h_r\right)$, heights above sea level; used instead of the land open-area model when the receiver is over water | `src/rf/propagation.ts :: calcPlaneEarthSeaLossDb`<br>`rfCompute.wgsl` / `rfFallback.glsl.ts` model 3 | $d, h_t, h_r$ (`m`) → `dB` |
| **ITU-R P.526 Knife-Edge Diffraction (Deygout, 3 edges)** | $v = h\sqrt{\frac{2(d_1+d_2)}{\lambda d_1 d_2}}$, $J(v) = 6.9 + 20\log_{10}\!\left(\sqrt{(v-0.1)^2+1} + v - 0.1\right)$ for $v > -0.78$ | `src/rf/propagation.ts :: calcKnifeEdgeLossDb`<br>`src/rf/propagation.ts :: calcTerrainDiffractionDb`<br>`src/rf/shaders/rfCompute.wgsl :: calcKnifeEdgeLoss` | $h, d_1, d_2$ (`m`), $f$ (`MHz`) → `dB` |
| **ITU-R P.530 / P.838 Tropical Rain Fade** | $\gamma_R = k_R R^{\alpha_R}$, $A_{\text{rain}} = \gamma_R \cdot d_{\text{km}} \cdot \frac{1}{1 + d_{\text{km}} / d_0(R)}$ | `src/rf/propagation.ts :: calcRainFadeDb`<br>`src/rf/gpuSolver.ts :: getRainGammaAndD0` | $d$ (`km`), $f$ (`MHz`), $R$ (`mm/hr`) → `dB` |
| **3D Sector Antenna Gain Roll-Off** | $A_H = \min\!\left(12(\Delta\phi/\phi_{3\text{dB}})^2, 25\right)$, $A_V = \min\!\left(12((\Delta\theta-\theta_{\text{tilt}})/\theta_{3\text{dB}})^2, 20\right)$ | `src/rf/propagation.ts :: calcSectorAntennaGainDb`<br>`src/rf/shaders/rfCompute.wgsl :: main` | Angles (`deg`), Peak Gain (`dBi`) → `dBi` |
| **Earth Curvature Bulge ($k$-factor)** | $h_{\text{bulge}} = \frac{d_1 d_2}{2 k R_e}$, $R_e = 6\,371\,000\text{ m}$, default $k = 4/3$ | `src/rf/propagation.ts :: calcEarthBulgeM`<br>`src/rf/backhaul.ts :: analyzeBackhaulLink` | $d_1, d_2, R_e$ (`m`), $k$ (dimless) → `m` |
| **First Fresnel Zone ($F_1$ & $60\% F_1$)** | $r_1 = \sqrt{\frac{\lambda d_1 d_2}{d_1 + d_2}}$, $r_{0.6} = 0.6 r_1$ | `src/rf/propagation.ts :: calcFirstFresnelRadiusM`<br>`src/rf/backhaul.ts :: analyzeBackhaulLink` | $d_1, d_2, \lambda$ (`m`) → `m` |
| **Parabolic dish gain** (55% efficiency) | $G = 17.8 + 20\log_{10} D + 20\log_{10} f$ | `src/rf/backhaul.ts :: calcDishGainDbi` | $D$ (`m`), $f$ (`GHz`) → `dBi` |
| **Multipath availability (Vigants-Barnett)** | $U = 6\cdot10^{-7}\,C\,f\,d^3\,10^{-A/10}$, $C$ from 1 (land) to 4 (warm sea) by share of the path over water | `src/rf/backhaul.ts :: calcLinkAvailabilityPct` | $d$ (`km`), $f$ (`GHz`), $A$ (`dB`) → `%` |
| **Multi-Sector / Tower Power Combination** | Serving: $\max_i(P_i)$; Composite: $10\log_{10}\!\left(\sum_i 10^{P_i/10}\right)$ | `src/rf/propagation.ts :: combinePowerDbm`<br>`src/rf/shaders/rfCompute.wgsl :: main` | `dBm` ↔ `mW` → `dBm` |

---

## 3. Automated Vitest RF Verification Suite ("Golden Benchmarks")

Run `npm test` (Vitest suite: `src/rf/__tests__/rfPhysics.test.ts`). The exact same benchmarks also execute live inside the app's **Study & Verify** modal via `src/rf/verification.ts`:

| Benchmark | Expected Target | Computed Output | Tolerance | Status |
|---|---|---|---|---|
| `FSPL(700 MHz, 1 km)` | `89.35 dB` | `89.35 dB` (`89.3497 dB`) | `± 0.05 dB` | **PASS** |
| `FSPL(700 MHz, 10 km)` | `109.35 dB` (`+20.00 dB/dec`) | `109.35 dB` (`+20.00 dB`) | `± 0.05 dB` | **PASS** |
| `FSPL(3500 MHz) - FSPL(700 MHz)` | `+13.98 dB` | `+13.98 dB` (`13.9794 dB`) | `± 0.05 dB` | **PASS** |
| `35 km Burias Pass Earth Bulge (k=4/3, Re=6371 km)` | `18.03 m` | `18.03 m` (`18.026 m`) | `± 0.10 m` | **PASS** |
| `35 km @ 5.8 GHz Midpoint F1 / 60% F1` | `21.27 m / 12.76 m` | `21.27 m / 12.76 m` | `± 0.10 m` | **PASS** |
| `Knife-Edge Diffraction at Grazing (v = 0)` | `6.02 dB` | `6.03 dB` (ITU-R P.526 Eq. 31) | `± 0.10 dB` | **PASS** |
| `Linear mW Power Sum (-80 dBm + -80 dBm)` | `-76.99 dBm` (never `-160 dBm`) | `-76.99 dBm` | `± 0.05 dB` | **PASS** |

*Note on grazing incidence:* The exact Fresnel-Kirchhoff integral at $v = 0$ is $-20\log_{10}(0.5) = 6.0206\text{ dB}$; ITU-R P.526 Eq. (31) yields $6.0328\text{ dB}$ ($+0.012\text{ dB}$ offset, well within `± 0.10 dB`) while guaranteeing smooth continuity across all $v > -0.78$.

---

### 3.1 Model revision 2026-12-18: why the map changed

Local knowledge reported that the existing Poblacion tower gives **no service** in Laurente, Makahoy or San Rafael, while the simulator showed those areas as covered. Four defects caused this:

1. **RSRP was computed from total transmit power.** RSRP is the power of a single resource element, about 31 dB below total power on a 20 MHz LTE carrier. Every prediction was therefore roughly 28 to 35 dB too strong. MIMO gain was also being added to RSRP, which is wrong.
2. **The model labelled "ITU-R P.1812" was plain free-space loss.** It is now an honest Hata/COST-231 open-area model, never below free space, using the tower's height above the receiver's ground.
3. **Diffraction only looked at one hill** with 32 samples per path. It now uses Deygout (main ridge plus the worst obstacle on each side), with about one sample every 50 m.
4. **Terrain was 150 m per cell.** It is now about 50 m per cell (see 1.1).

Effect at the Poblacion baseline site (same assumed tower: 28 m AGL, 1800 MHz, 40 dBm, omni 13 dBi):

| Point | Before fix | After fix |
|---|---|---|
| Poblacion | strong | −78 dBm (Strong) |
| Laurente | −98 dBm (OK) | below −155 dBm (No signal) |
| San Rafael | −81 dBm (Strong) | −136 dBm (No signal) |
| Boca Chica | −89 dBm (OK) | −138 dBm (No signal) |

The new numbers agree with what residents report. The baseline tower's exact position, height, band and power are still **assumed** and should be replaced with the operator's real values. The validation figures in section 4 were produced by the old model and must be re-derived.

### 3.2 Model revision 2026-12-18 (b): signal over the sea

A second field report: on the RoRo ferry, phones kept low-data service out to about **16 to 19 km** from San Pascual and then dropped. The model only reached 6 to 7 km over water. Two causes:

1. **The existing towers were modelled far weaker than any real macro site** (10 W, 13 dBi, 2.5 dB feeder). They now use standard values: 40 W (46 dBm) for 20 MHz LTE 1800, 20 W (43 dBm) for the 850 MHz layer, 2 dB jumper loss. The real sites use three sector panels (about 17 dBi at 1800 MHz, 15.5 dBi at 850 MHz) whose directions are unknown, so each site is drawn as one all-round antenna at the direction-averaged gain (13.5 dBi and 12 dBi). The planning margin is 6 dB (see below).
2. **Over water the land open-area (Hata) formula was used.** Hata is fitted to land measurements. Over open sea the ground reflection dominates and the two-ray plane-earth model applies; at 15 to 20 km it predicts about 4 dB less loss at 850 MHz and about 11 dB less at 1800 MHz. Coastal hills and Earth curvature are still handled by the diffraction term.

3. **Planning margin lowered from 10 dB to 6 dB.** 10 dB meant the edge of the drawn area was good about 90% of the time, which read as too pessimistic. 6 dB (good about 75% of the time, location spread ~8 dB) is the usual basis for published coverage maps.

Result for the existing Poblacion sites (Weak tier, RSRP ≥ −110 dBm, after the 6 dB margin):

| Check | Before | After | Field report |
|---|---|---|---|
| Usable signal over open water (north and west) | 6 to 7 km | about 21 km | 16 to 19 km, then dropped |
| Laurente | No signal | No signal (≈ −139 dBm) | No service |
| San Rafael (centre) | No signal | No signal (≈ −124 dBm) | No service |
| Cueva | No signal | No signal (≈ −157 dBm) | — |

**Proposed towers use the same equipment.** Every proposed tower (the two starter sites and any tower added on the map) now defaults to the existing sites' setup, `STANDARD_SITE` in `src/data/presets.ts`: LTE 1800 MHz, 40 W, one all-round 13.5 dBi antenna, 6 dB margin, 30 m tower. Earlier defaults (700 MHz, 16 dBi three-sector panels, 45 to 50 m towers) made new sites look far stronger than anything operating on the island. Band, antennas and height can still be changed per tower.

**Pinamasingan lagoon joined to the sea.** The lagoon near Pinamasingan (≈ 13.106° N, 123.033° E) is real, and it opens to the sea through a narrow channel on its north-east side, by Cueva. The elevation tiles record that channel as 1 to 3 m, so the lagoon looked like a closed inland lake. A short-lived fix that filled the "lake" in as land was wrong and has been removed. The channel is now cut back to sea level when elevation is loaded (`KNOWN_WATERWAYS` and `carveKnownWaterways` in `src/rf/demLoader.ts`). The route was traced from satellite imagery. The code then finds the lowest ground within 400 m of that trace and lowers a 180 m wide band along it to 0 m. The result was checked by laying the model's water mask over Esri World Imagery: the lagoon, the channel and the open sea line up with the photo.

**Dramatic relief.** The map's terrain is drawn with a low evening sun (24° above the horizon, from the north-west), with long shadows cast behind ridges. Steep slopes get a bare-rock tint, and the height exaggeration is now 2×. Together these show how rugged the island is. This changes the drawing only, not the signal model. It can be turned off under Map settings → Dramatic relief.

**Weather on the map.** Rain, Monsoon and Typhoon also show as moving rain, clouds and a rougher sea (`src/map/weather/`). This is an illustration only. The wind directions are typical ones (south-west monsoon; a typhoon passing north-east of the island and turning counterclockwise), the typhoon turns far faster than a real one, and its position is fixed. The effect of rain on the signal comes from the rain rates in `src/rf/constants.ts` and does not depend on what is drawn. It can be turned off under Map settings → Show weather on the map, and it is left out of exported pictures.

The map now draws signal over the sea (usable levels only; no grey "no signal" wash on water), fading out at the edge of the analysis area. The solver range was raised from 28 km to 40 km so a hard range cut-off no longer shows.

### 3.3 Model revision 2026-12-18 (c): where each tower gets its signal from

The old planner checked one dish link at a time between points typed in by hand. Checked against the elevation grid, several of those points were wrong, so the links it approved could not be trusted:

1. **Mainland "ridges" were on low ground.** The source points sat at 9–17 m although the labels claimed 120–185 m. They now stand on real summits in the grid: Balatan (about 136 m), San Andres (about 216 m) and Pasacao (about 130 m).
2. **The "Central Ridge Repeater" was at 19 m**, not 285 m. Relays are no longer typed in; the app finds ridges in the terrain.
3. **96 samples per link** left gaps of about 370 m on a 35 km path, enough to step over a hill. Links are now sampled about every 50 m. Balatan to Site Bravo changed from "marginal" to "blocked" because of this.
4. **The dish was set higher than the tower** (42 m on a 30 m mast). It now hangs 3 m below the top of its tower.
5. **Dish gain was the same at every frequency.** It now follows dish size (1.2 m) and frequency.

**How a path is chosen** (`src/rf/feedNetwork.ts :: solveFeedNetwork`). A new tower may connect to a town tower already on air, a mainland hill, or another new tower, up to 60 km away. In order of preference:

1. A direct beam that keeps 60% of the first Fresnel zone open. Among several, the one with the shortest total path and the fewest hops wins.
2. A relay (20 m mast) on a Burias ridge of at least 60 m that can see both ends, no more than 12 km from the tower. Relays close to the tower are preferred because they can share its access and power.
3. A direct beam with reduced clearance, shown as "May drop out".
4. If nothing works, the least obstructed beam is drawn up to the hill that stops it.

When a direct beam is not clear, the app also searches for the lowest tower height (5 m steps, up to 80 m) that would clear one.

**Assumptions to confirm before relying on a path:**

- Each mainland hill has, or can get, a fiber connection. The app only checks the terrain.
- The mainland routes of the San Pascual and Claveria towers are *likely* routes (nearest hill with a clear view). Operators do not publish them, so they are drawn dotted.
- Sharing a town tower needs its operator's agreement and spare capacity.
- The elevation grid has no reliable tree or building heights. Add canopy height (often 15–25 m for coconut) to the clearance check on site.
- Availability covers multipath fading only (Vigants-Barnett). Power cuts, equipment faults and wind damage are not included.
- Received levels assume full transmit power. On links of a few kilometres a real radio must turn its power down to avoid overloading the receiver.

### 3.4 Model revision 2026-12-18 (d): how many people each tower serves

**What was wrong before.** The app had 15 places with round population figures and no source. Only 11 of San Pascual's 22 barangays were listed, three pins stood in a different barangay from their label, and Mababang Baybay was filed under San Pascual although it belongs to Claveria. Coverage was an average over a circle of land, so empty hills counted as much as a town. All of this is replaced.

| | Old | New |
|---|---|---|
| San Pascual people with usable signal today | 12% | **7%** |
| With Site Alpha and Site Bravo | 15% | **10%** |

The signal map itself did not change. Only who is counted, and where, did.

**People** (`scripts/build_population.py` → `src/data/burias-population.json`)

1. Head counts are the 2020 Census of Population and Housing, per barangay. They add up exactly to the official totals: San Pascual 44,449 and Claveria 42,142. Barangay counts from the 2024 census could not be found in public; its municipal totals are 44,641 (+0.4%) and 40,733 (−3.3%).
2. Within a barangay, people are placed on 3 arc-second cells (~90 m) where homes are seen: half by Meta/CIESIN HRSL v1.5 (30 m grid), half by roof area in Google Open Buildings v3 (roofs capped at 200 m² so schools and warehouses do not count as many homes). Each misses homes the other finds.
3. Cells are rounded to whole people without changing any barangay total.

**Giving people to towers** (`src/rf/servedPopulation.ts :: computePopulationServed`)

- Each tower is solved on its own. A cell belongs to the site with the strongest signal there, if that is at least −100 dBm, the map's "OK" limit. Nobody is counted twice, and the sites add up to the total with usable signal.
- "Served" follows the UN indicator 9.c.1: people living within range of a signal, whether or not they own a phone.
- The two San Pascual towers that stand side by side are one site; the mast on the Bolod hill, 0.9 km away, is another. The two belong to different networks and a Globe phone cannot use a Smart tower, so splitting people between them by signal strength would mean nothing. What each reaches alone is in the JSON export. A new tower likewise only helps customers of the networks that use it.

**Busy hour** (`busyHourPeople`). One antenna in 20 MHz gives its users about 20.5 Mbps together when busy (NGMN, *Guidelines for LTE Backhaul Traffic Estimation*, 2011, table 1). Planning 50 kbps per phone user at the busiest hour (Elnashar, *Practical Aspects of LTE Network Design and Deployment*, section V) that is 410 users; the same paper's own method (33 Mbps, 70% loading, 20% peak margin) gives 385. With 91% of residents on a smartphone (Nielsen rural survey, 2025, people aged 10 and over, so high for a whole population) one antenna has room for about 450 residents. 5G is treated as no more efficient than 4G. Not shown for towers already on air, whose equipment is unknown.

**How far to trust the numbers** (default plan, 640 px, CPU solver; worked out before revisions (e) and (f), see 3.6 for the current figures)

| Case | San Pascual today → new | More people served | Site Alpha | Site Bravo |
|---|---|---|---|---|
| As shown | 7% → 10% | 1,412 | 1,110 | 302 |
| People placed by HRSL only | 7% → 10% | 1,361 | 1,030 | 331 |
| People placed by buildings only | 7% → 11% | 1,449 | 1,176 | 273 |
| All signal 6 dB weaker | 4% → 5% | 380 | 275 | 105 |
| All signal 6 dB stronger | 9% → 14% | 2,319 | 1,758 | 681 |

Where people are placed hardly matters. The signal prediction does, so a measured drive test is the best way to firm up these counts.

**Not covered**

- About 10,800 people in the south of Claveria live past the southern edge of the elevation data (12.82° N). They are listed as not counted. The Claveria town tower does not reach them in this model (below −130 dBm at the edge).
- Barangay outlines are indicative, not legal boundaries.
- People are counted at home, not at work, at school or at sea.

Sources: [PhilAtlas San Pascual](https://www.philatlas.com/luzon/r05/masbate/san-pascual.html), [PhilAtlas Claveria](https://www.philatlas.com/luzon/r05/masbate/claveria.html), [HRSL](https://registry.opendata.aws/dataforgood-fb-hrsl/), [Open Buildings](https://sites.research.google/gr/open-buildings/), [barangay outlines](https://github.com/faeldon/philippines-json-maps), [SDG 9.c.1](https://worldbank.github.io/sdg-metadata/phase-2/metadata/en/9-c-1), [NGMN](https://ngmn.org/wp-content/uploads/NGMN_Whitepaper_Guideline_for_LTE_Backhaul_Traffic_Estimation.pdf), [Elnashar](https://arxiv.org/pdf/1810.02970), [Nielsen](https://www.nielsen.com/news-center/2025/new-nielsen-rural-survey-reveals-the-changing-media-habits-of-filipinos-outside-major-cities/).

### 3.5 Model revision 2026-12-18 (e): ITU-R P.1812 Delta-Bullington, slant-path canopy, & SINR/sector capacity

Five under-the-hood physics, capacity, and solver-performance upgrades (all in exact parity across CPU, WebGPU WGSL, and WebGL2 GLSL):

1. **Single-pass ITU-R P.1812-6 Delta-Bullington diffraction:** Replaces the earlier Hata Open + 2-pass Deygout stack on the default `terrain-empirical` model. Starts from exact FSPL and adds Delta-Bullington (`L_b_actual + max(0, L_sph - L_b_smooth)`), removing the 11–18 dB double-counting bias in deep multi-ridge valleys, eliminating the +1.33 dB discontinuity at 1500 MHz, fixing the 11–12 dB over-sea 850 MHz penalty, and cutting DEM raymarch reads ~2×.
2. **Path water fraction (no coastline cliff):** Counts sea-level samples along the raymarch path in the same pass so over-water propagation clarity scales smoothly with water share rather than flipping abruptly at `rxGround <= 0.6 m` (removing the artificial ~8 dB shoreline jump on Sombrero Island and low coastal beaches).
3. **Geometry-aware coconut canopy attenuation (ITU-R P.833-10):** Replaces flat island-wide foliage constants with slant-path maximum-attenuation loss driven by canopy height (`5 / 12 / 18 m`) and receiver arrival angle $\alpha$ — steep look-down from ridges passes through less canopy than grazing valley paths.
4. **SINR-, sector-load-, indoor-, and backhaul-aware people served (`src/rf/servedPopulation.ts`):** Tracks steady-indoor headcount (`>= -88 dBm` outdoor to survive ~12 dB hollow-block/GI wall loss + handset uplink), computes per-cell downlink SINR (including co-channel interference from neighboring sites) and harmonic-mean proportional-fair spectral efficiency, accounts for lopsided population load on multi-sector directional towers, and caps busy-hour room by the tower's microwave backhaul link (`siteBusyHourCapacity`).
5. **Solver & allocation hot-path optimizations:** Reuses persistent WebGPU sector buffers and bind groups, combines multi-tower coverage grids in a single allocation (`combineCoverageList`), and evaluates the 6,071 population cells with zero-allocation direct grid indexing.

### 3.6 Model revision 2026-12-20 (f): finer signal map

| Map detail | Signal cell | Terrain checked every | Grid |
|---|---|---|---|
| Standard (the old setting) | ~90 m | 50 m, up to 160 samples | 640 × 640 |
| **High (default)** | ~55 m | 25 m, up to 280 samples | 1024 × 1024 |
| Ultra | ~37 m | 18 m, up to 360 samples | 1536 × 1536 |

The solver also now reads the more detailed island elevation grid (2600 × 2150, ~24 m cells) instead of the regional one (2048 × 2048, ~40 m). It goes back to the regional grid when a tower stands outside the island grid. The elevation source itself is about 30 m, so checking closer than that smooths the result but adds no new terrain.

**The headline moved from 8% → 11% to 7% → 10%.** Equipment, people and formulas are the same; only the detail changed. The finer model finds ridges and gaps the coarser one smoothed over.

| San Pascual people with usable signal (of 44,449) | Today | With Site Alpha and Site Bravo | More people served |
|---|---|---|---|
| Standard, regional elevation (old default) | 3,381 (7.6%) | 4,750 (10.7%) | 1,369 |
| **High (default)** | **2,973 (6.7%)** | **4,399 (9.9%)** | **1,426** |
| Ultra | 3,122 (7.0%) | 4,569 (10.3%) | 1,447 |
| High, all signal 6 dB weaker | 1,370 (3.1%) | 1,634 (3.7%) | 264 |
| High, all signal 6 dB stronger | 5,719 (12.9%) | 8,070 (18.2%) | 2,351 |

Map detail moves the gain by under 6%. A 6 dB error in the signal prediction moves it far more, so a measured drive test is still the best way to firm up these counts. (CPU solver; the app's GPU solver gives the same percentages.) These figures used the old tower positions; 3.7 has the current ones.

### 3.7 Data revision 2026-12-23: where the San Pascual towers really stand

The three San Pascual towers had been placed by guess, in woodland. A resident supplied two satellite photos showing the real ones. Each photo was matched to Esri World Imagery on four landmarks (road bends, roofs, the edge of a clearing). The landmarks agree within 2 m, and the tower bases should be right within about 10 m.

| Tower | Position | Ground | What is known |
|---|---|---|---|
| Tall lattice tower | 13.12837° N, 122.97875° E | 47 m | Labeled Globe on the photo |
| Tall lattice tower, 23 m east of it | 13.12840° N, 122.97897° E | 52 m | Operator **assumed** to be Smart |
| Slim mast by the road junction | 13.12582° N, 122.98695° E | 105 m | Carries dishes. Operator **not known** |

All three are in Barangay Bolod. The old pins were 0.4 to 0.8 km off. Heights (28, 30 and 25 m), bands and power are still **assumed**. Smart's 850 MHz is on the second lattice tower and the mast gets the standard 1800 MHz setup.

| San Pascual people with usable signal (of 44,449) | Today | With Site Alpha and Site Bravo | More people served |
|---|---|---|---|
| Old positions | 2,973 (6.7%) | 4,399 (9.9%) | 1,426 |
| **Photo positions** | **6,206 (14.0%)** | **7,187 (16.2%)** | **981** |

Most of the rise is in Bolod (23% to 80% of its people) and Terraplin (66% to 99%), because the mast stands on higher ground than any of the old pins. Site Alpha gains fewer people as a result: the mast already reaches part of its area.

Checked against the field reports in 3.1 and 3.2:

- **Laurente:** still nobody with usable signal. Agrees.
- **San Rafael:** its center still has no signal, but the model now gives usable signal to 13% of its people (it was 1%). Residents report **no service**, so this part is probably too optimistic. The mast may be weaker, lower or aimed elsewhere than assumed. Needs a check on site.
- **Sea:** weak signal reaches about 24 to 26 km west and north-west (23 to 24 km before), against 16 to 19 km reported on the ferry. Also on the optimistic side.

**Where new towers connect.** The mast sees the mainland hills, Site Alpha and Site Bravo, so both starter sites now connect straight to it and Site Bravo no longer needs a relay. This holds for any mast height from 15 to 30 m (`tests/feedNetwork.test.ts`). It depends on the mast's owner agreeing to share it.

## 4. External Cross-Validation Protocol

To independently audit predictions before civil procurement, replicate **Site Alpha — San Pascual North Ridge** (`13.1165° N, 123.0055° E`, 45 m AGL lattice, 700 MHz LTE B28, 43 dBm TX, 1.5 dB feeder loss, 16 dBi 65° sector aimed 290° NW with 4° total downtilt) and the **36 km Balatan hill (`13.3244° N, 123.2489° E`, dish 40 m AGL) ↔ Poblacion town tower (`13.1285° N, 122.9841° E`, dish 27 m AGL) 6.0 GHz dish link** in external RF tools:

> **Note:** The site description and the expected values in this table are from the earlier 700 MHz, 45 m starter configuration. Since the revision in section 3.2, Site Alpha defaults to the standard 1800 MHz, 30 m setup. Read the current expected values from the app (point at each check point) before running an audit.

| Validation Check Point | Burias RF Studio | Ubiquiti ISP Design Center | CloudRF / Radio Mobile | Acceptable Variance |
|---|---|---|---|---|
| **Bolod Poblacion** (`13.1271° N, 122.9791° E`) | `-74 to -82 dBm` (Strong) | *Record during LGU audit* | *Record during LGU audit* | `± 4 dB` |
| **Sombrero Island** (`13.1435° N, 122.8455° E`, over-water) | `-93 to -101 dBm` (Usable) | *Record during LGU audit* | *Record during LGU audit* | `± 5 dB` |
| **San Pedro Interior** (`13.0685° N, 123.0120° E`, shadowed) | `-106 to -118 dBm` (Diff.) | *Record during LGU audit* | *Record during LGU audit* | `± 6 dB` |
| **Balatan ↔ Poblacion 6 GHz (36.0 km)** | FSPL `139.1 dB`, $F_1 = 21.2\text{ m}$ | *Record during LGU audit* | *Record during LGU audit* | `± 1.5 dB` / `± 1 m` |

---

## 5. Known Simplifications & Physical Field-Survey Checklist

### 5.1 What a Browser RF Model Cannot Determine
1. **Live Co-Channel & Adjacent-Channel RF Interference:** Unlicensed 5.8 GHz WISP links and stray mainland LTE cells crossing Burias Pass/Ragay Gulf can elevate the real noise floor.
2. **Site Geotechnical & Typhoon Wind Load:** Coastal ridges above 140 m AMSL on Burias experience severe wind-speedup during Signal #3–#5 typhoons (NSCP Wind Zone 1, ≥ 240 kph design gust). Karst limestone foundations require physical soil testing.
3. **Power Grid & Fuel Logistics:** MASELCO distribution lines experience frequent island outages; ridge towers require 3–5 day LiFePO4 battery autonomy + solar arrays or genset access roads.
4. **Land Tenure, Right-of-Way & Permits:** Lot titles, Sangguniang Bayan resolutions, CAAP aviation height clearance, DENR ECC/CNC, and NTC spectrum/RSL authorizations.
5. **Micro-Scale Building & Canopy Penetration:** Concrete hollow-block walls, galvanized iron roofing, and dense palm groves around individual barangay halls cause 8–20 dB local variation.

### 5.2 Recommended Physical Site-Survey Checklist
- [ ] **UAV / Drone Line-of-Sight Survey:** Fly a drone to planned dish elevation (e.g., 45 m AGL) at both Burias ridge and Balatan/Pasacao donor ridge; capture 360° horizon panoramas to verify zero palm-tree obstruction in the `60% F1` zone.
- [ ] **Spectrum Analyzer Sweep:** Measure ambient RF noise floor in 700/850/1800 MHz and 5.8/6 GHz bands over 24 hours (including coastal evening ducting hours over Burias Pass).
- [ ] **Drive / Boat Baseline Walk-Test:** Log GPS-tagged RSRP across Bolod, Laurente, Cueva, Dangcalan, San Pedro, Mapanique, Mabini, Malaking Ilog, and offshore Sombrero/Animasola boats.
- [ ] **Civil, Power & Regulatory Package:** Borehole geotechnical report, structural wind-load calculation, MASELCO tapping point inspection, lot deed/usufruct agreement, CAAP clearance, and NTC permit filing.
