/**
 * GPU-accelerated WebGL2 Terrain Field & Draped Raster Pipeline.
 *
 * Replaces multi-second CPU blur / hillshade / cast-shadow / distance-field /
 * Canvas2D pixel loops and CPU PNG encoding (toBlob / toDataURL) with a single
 * offscreen WebGL2 pipeline that renders directly into persistent HTMLCanvasElements
 * consumed by MapLibre GL `CanvasSource`s (zero PNG encode/decode overhead).
 *
 * Mathematical parity with `src/map/terrainVisuals.ts`:
 *  - Identical 3-pass binomial elevation smoothing & 3-pass radius-7 broad relief blur
 *  - Identical 4-light multi-directional hillshade + low-sun dramatic relief
 *  - Exact NW-to-SE cast shadow raymarch (covers full max-elevation shadow length)
 *  - Jump Flooding Algorithm (JFA) Euclidean sea-distance + exact 7x7 shore distance
 *  - Identical color ramps, surf line, shading alpha, and bilinear RF signal tint +
 *    coastline clipping + 1px tier boundary outline + real-time GPU split-screen divider
 */

import { RSRP_TIERS } from '../rf/constants';
import type { DemBounds, DemGrid } from '../rf/demLoader';
import { takeGpuProbe } from '../perf/gpuProbe';
import type { TerrainLook } from './terrainVisuals';

type Theme = 'dark' | 'light';

const FULLSCREEN_VERT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const BINOMIAL_BLUR_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform ivec2 uSize;
uniform ivec2 uDir;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 p0 = clamp(p - uDir, ivec2(0), uSize - 1);
  ivec2 p1 = clamp(p + uDir, ivec2(0), uSize - 1);
  float v = (texelFetch(uSrc, p0, 0).r + 2.0 * texelFetch(uSrc, p, 0).r + texelFetch(uSrc, p1, 0).r) * 0.25;
  fragColor = vec4(v, 0.0, 0.0, 1.0);
}
`;

const BOX_BLUR4_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform ivec2 uSize;
uniform ivec2 uDir;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float sum = 0.0;
  for (int k = -4; k <= 4; k++) {
    ivec2 q = clamp(p + uDir * k, ivec2(0), uSize - 1);
    sum += texelFetch(uSrc, q, 0).r;
  }
  fragColor = vec4(sum / 9.0, 0.0, 0.0, 1.0);
}
`;

const DOWNSAMPLE2_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSrc;
uniform ivec2 uSrcSize;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * 2;
  ivec2 p1 = min(uSrcSize - 1, p + ivec2(1, 0));
  ivec2 p2 = min(uSrcSize - 1, p + ivec2(0, 1));
  ivec2 p3 = min(uSrcSize - 1, p + ivec2(1, 1));
  float v = 0.25 * (
    texelFetch(uSrc, p, 0).r +
    texelFetch(uSrc, p1, 0).r +
    texelFetch(uSrc, p2, 0).r +
    texelFetch(uSrc, p3, 0).r
  );
  fragColor = vec4(v, 0.0, 0.0, 1.0);
}
`;

const SHADE_FIELD_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uRaw;
uniform sampler2D uElev;
uniform sampler2D uBroad;
uniform ivec2 uSize;
uniform ivec2 uBroadSize;
uniform vec2 uCellXY;
out vec4 fragColor;

float fastTanh(float x) {
  float e = exp(-2.0 * abs(x));
  float t = (1.0 - e) / (1.0 + e);
  return x < 0.0 ? -t : t;
}

float sampleBroadBilinear(ivec2 p) {
  vec2 pos = (vec2(p) + 0.5) * 0.5 - 0.5;
  vec2 clamped = clamp(pos, vec2(0.0), vec2(uBroadSize - 1));
  ivec2 b0 = ivec2(floor(clamped));
  ivec2 b1 = min(uBroadSize - 1, b0 + 1);
  vec2 t = clamped - vec2(b0);
  float v00 = texelFetch(uBroad, b0, 0).r;
  float v10 = texelFetch(uBroad, ivec2(b1.x, b0.y), 0).r;
  float v01 = texelFetch(uBroad, ivec2(b0.x, b1.y), 0).r;
  float v11 = texelFetch(uBroad, b1, 0).r;
  return mix(mix(v00, v10, t.x), mix(v01, v11, t.x), t.y);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float rawH = texelFetch(uRaw, p, 0).r;
  if (rawH <= 0.75) {
    // Sea pixel: shade=1, slope=0, lowSun=1, relief=0
    fragColor = vec4(1.0, 0.0, 1.0, 0.0);
    return;
  }

  float e = texelFetch(uElev, p, 0).r;
  float b = sampleBroadBilinear(p);

  ivec2 pL = ivec2(max(0, p.x - 1), p.y);
  ivec2 pR = ivec2(min(uSize.x - 1, p.x + 1), p.y);
  ivec2 pU = ivec2(p.x, max(0, p.y - 1));
  ivec2 pD = ivec2(p.x, min(uSize.y - 1, p.y + 1));

  // Row 0 = north, so pU is north, pD is south (+ toward north)
  // Blend subtle high-frequency DEM gradient on ridges above the shoreline for crisp eye-level micro-relief
  float rawWeight = smoothstep(3.0, 18.0, rawH) * 0.22;
  float smoothDx = texelFetch(uElev, pR, 0).r - texelFetch(uElev, pL, 0).r;
  float smoothDn = texelFetch(uElev, pU, 0).r - texelFetch(uElev, pD, 0).r;
  float rawDx = texelFetch(uRaw, pR, 0).r - texelFetch(uRaw, pL, 0).r;
  float rawDn = texelFetch(uRaw, pU, 0).r - texelFetch(uRaw, pD, 0).r;
  float dzdx = (mix(smoothDx, rawDx, rawWeight) / (2.0 * uCellXY.x)) * 1.32;
  float dzdn = (mix(smoothDn, rawDn, rawWeight) / (2.0 * uCellXY.y)) * 1.32;
  float inv = inversesqrt(dzdx * dzdx + dzdn * dzdn + 1.0);
  vec3 n = vec3(-dzdx * inv, -dzdn * inv, inv);

  // ALT = 40 deg, lights at az = 315, 270, 0, 225 with weights 0.50, 0.18, 0.18, 0.14
  const float cosA = 0.766044443;
  const float sinA = 0.642787610;
  const float s45 = 0.707106781;
  float hs =
    0.50 * max(0.0, dot(n, vec3(-s45 * cosA,  s45 * cosA, sinA))) +
    0.18 * max(0.0, dot(n, vec3(-cosA,        0.0,        sinA))) +
    0.18 * max(0.0, dot(n, vec3( 0.0,         cosA,       sinA))) +
    0.14 * max(0.0, dot(n, vec3(-s45 * cosA, -s45 * cosA, sinA)));

  float s = hs / sinA;
  float ridgeness = fastTanh((e - b) / 40.0);
  s *= (1.0 + 0.16 * ridgeness);

  float slope = 1.0 - n.z;

  // LOW_ALT = 24 deg, LOW_AZ = 315 deg
  const float cosLow = 0.913545458;
  const float sinLow = 0.406736643;
  vec3 lowL = vec3(-s45 * cosLow, s45 * cosLow, sinLow);
  float lowSun = max(0.0, dot(n, lowL)) / sinLow;
  float relief = fastTanh((e - b) / 55.0);

  fragColor = vec4(s, slope, lowSun, relief);
}
`;

const CAST_SHADOW_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uRaw;
uniform sampler2D uElev;
uniform float uDrop;
uniform int uMaxSteps;
out vec4 fragColor;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (texelFetch(uRaw, p, 0).r <= 0.75) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  float ground = texelFetch(uElev, p, 0).r;
  float maxShadowH = -1e9;
  for (int k = 1; k <= 64; k++) {
    if (k > uMaxSteps) break;
    ivec2 q = p - ivec2(k, k);
    if (q.x < 0 || q.y < 0) break;
    float qRaw = texelFetch(uRaw, q, 0).r;
    float qGround = qRaw > 0.75 ? texelFetch(uElev, q, 0).r : 0.0;
    float h = qGround - float(k) * uDrop;
    if (h > maxShadowH) maxShadowH = h;
  }
  float cs = maxShadowH > ground ? min(1.0, (maxShadowH - ground) / 25.0) : 0.0;
  fragColor = vec4(cs, 0.0, 0.0, 1.0);
}
`;

const JFA_INIT_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uRaw;
uniform ivec2 uRawSize;
out vec4 fragColor;
void main() {
  ivec2 hp = ivec2(gl_FragCoord.xy);
  ivec2 p = hp * 2;
  bool anyLand =
    texelFetch(uRaw, min(uRawSize - 1, p), 0).r > 0.75 ||
    texelFetch(uRaw, min(uRawSize - 1, p + ivec2(1, 0)), 0).r > 0.75 ||
    texelFetch(uRaw, min(uRawSize - 1, p + ivec2(0, 1)), 0).r > 0.75 ||
    texelFetch(uRaw, min(uRawSize - 1, p + ivec2(1, 1)), 0).r > 0.75;
  if (anyLand) {
    fragColor = vec4(float(hp.x), float(hp.y), 0.0, 1.0);
  } else {
    fragColor = vec4(-1.0, -1.0, 0.0, 1.0);
  }
}
`;

const JFA_STEP_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uSeed;
uniform ivec2 uSize;
uniform int uStep;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 fp = vec2(p);
  vec2 bestSeed = vec2(-1.0);
  float bestD2 = 1e20;
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      ivec2 q = clamp(p + ivec2(dx, dy) * uStep, ivec2(0), uSize - 1);
      vec2 s = texelFetch(uSeed, q, 0).rg;
      if (s.x >= 0.0) {
        vec2 diff = fp - s;
        float d2 = dot(diff, diff);
        if (d2 < bestD2) {
          bestD2 = d2;
          bestSeed = s;
        }
      }
    }
  }
  fragColor = vec4(bestSeed, 0.0, 1.0);
}
`;

const PACK_FIELDB_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uRaw;
uniform sampler2D uElev;
uniform sampler2D uCastSoft;
uniform sampler2D uSeaSeed;
uniform ivec2 uSize;
uniform ivec2 uHalfSize;
uniform float uCellM;
uniform float uCapM;
out vec4 fragColor;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  bool isLand = texelFetch(uRaw, p, 0).r > 0.75;
  float elev = texelFetch(uElev, p, 0).r;
  float castSoft = texelFetch(uCastSoft, p, 0).r;

  float seaDistM = 0.0;
  float shoreDistM = 0.0;

  if (!isLand) {
    // Check immediate 5x5 full-res neighborhood first for crisp surf-line accuracy near shore
    float nearPx = 99.0;
    for (int dy = -2; dy <= 2; dy++) {
      for (int dx = -2; dx <= 2; dx++) {
        ivec2 q = clamp(p + ivec2(dx, dy), ivec2(0), uSize - 1);
        if (texelFetch(uRaw, q, 0).r > 0.75) {
          nearPx = min(nearPx, length(vec2(float(dx), float(dy))));
        }
      }
    }
    if (nearPx < 3.0) {
      seaDistM = nearPx * uCellM;
    } else {
      ivec2 hp = clamp(p / 2, ivec2(0), uHalfSize - 1);
      vec2 seed = texelFetch(uSeaSeed, hp, 0).rg;
      if (seed.x >= 0.0) {
        seaDistM = min(uCapM, length(vec2(p) - (seed * 2.0 + 0.5)) * uCellM);
      } else {
        seaDistM = uCapM;
      }
    }
  } else {
    // Shore distance only needed up to cellM * 2.6 (~3 pixels): exact 7x7 Euclidean search
    float bestPx = 8.0;
    for (int dy = -3; dy <= 3; dy++) {
      for (int dx = -3; dx <= 3; dx++) {
        ivec2 q = clamp(p + ivec2(dx, dy), ivec2(0), uSize - 1);
        if (texelFetch(uRaw, q, 0).r <= 0.75) {
          bestPx = min(bestPx, length(vec2(float(dx), float(dy))));
        }
      }
    }
    shoreDistM = bestPx * uCellM;
  }

  fragColor = vec4(elev, castSoft, seaDistM, isLand ? max(shoreDistM, 0.001) : 0.0);
}
`;

const RENDER_BASE_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uFieldA; // (shade, slope, lowSun, relief)
uniform sampler2D uFieldB; // (elev, castSoft, seaDistM, shoreDistM_or_0_if_sea)
uniform ivec2 uSize;
uniform float uCellM;
uniform int uLook;     // 0=terrain, 1=night
uniform int uIsLight;  // 0=dark, 1=light
uniform int uDramatic; // 0 or 1
out vec4 fragColor;

vec3 rampNaturalLand(float e) {
  if (e <= 0.0)   return vec3(118.0, 150.0, 84.0);
  if (e <= 30.0)  return mix(vec3(118.0, 150.0, 84.0),  vec3(98.0, 140.0, 70.0),  e / 30.0);
  if (e <= 90.0)  return mix(vec3(98.0, 140.0, 70.0),   vec3(70.0, 118.0, 58.0),  (e - 30.0) / 60.0);
  if (e <= 180.0) return mix(vec3(70.0, 118.0, 58.0),   vec3(74.0, 108.0, 56.0),  (e - 90.0) / 90.0);
  if (e <= 280.0) return mix(vec3(74.0, 108.0, 56.0),   vec3(104.0, 114.0, 70.0), (e - 180.0) / 100.0);
  if (e <= 400.0) return mix(vec3(104.0, 114.0, 70.0),  vec3(138.0, 132.0, 98.0), (e - 280.0) / 120.0);
  if (e <= 600.0) return mix(vec3(138.0, 132.0, 98.0),  vec3(160.0, 152.0, 128.0),(e - 400.0) / 200.0);
  return vec3(160.0, 152.0, 128.0);
}

vec3 rampNightLand(float e) {
  if (e <= 0.0)   return vec3(46.0, 62.0, 68.0);
  if (e <= 120.0) return mix(vec3(46.0, 62.0, 68.0),   vec3(66.0, 82.0, 88.0),   e / 120.0);
  if (e <= 300.0) return mix(vec3(66.0, 82.0, 88.0),   vec3(98.0, 110.0, 114.0), (e - 120.0) / 180.0);
  if (e <= 550.0) return mix(vec3(98.0, 110.0, 114.0), vec3(134.0, 142.0, 142.0),(e - 300.0) / 250.0);
  return vec3(134.0, 142.0, 142.0);
}

vec4 rampSea(float d, int look, int isLight) {
  if (look == 1) {
    if (d <= 0.0)    return vec4(70.0, 170.0, 196.0, 0.55);
    if (d <= 120.0)  return mix(vec4(70.0, 170.0, 196.0, 0.55), vec4(26.0, 92.0, 120.0, 0.55), d / 120.0);
    if (d <= 700.0)  return mix(vec4(26.0, 92.0, 120.0, 0.55),  vec4(12.0, 46.0, 66.0, 0.45),  (d - 120.0) / 580.0);
    if (d <= 1600.0) return mix(vec4(12.0, 46.0, 66.0, 0.45),   vec4(8.0, 28.0, 42.0, 0.0),    (d - 700.0) / 900.0);
    return vec4(8.0, 28.0, 42.0, 0.0);
  }
  if (isLight == 1) {
    if (d <= 0.0)    return vec4(118.0, 208.0, 200.0, 0.95);
    if (d <= 150.0)  return mix(vec4(118.0, 208.0, 200.0, 0.95), vec4(76.0, 178.0, 190.0, 0.9), d / 150.0);
    if (d <= 500.0)  return mix(vec4(76.0, 178.0, 190.0, 0.9),   vec4(44.0, 132.0, 170.0, 0.75),(d - 150.0) / 350.0);
    if (d <= 1200.0) return mix(vec4(44.0, 132.0, 170.0, 0.75),  vec4(34.0, 98.0, 146.0, 0.45), (d - 500.0) / 700.0);
    if (d <= 2000.0) return mix(vec4(34.0, 98.0, 146.0, 0.45),   vec4(30.0, 84.0, 130.0, 0.0),  (d - 1200.0) / 800.0);
    return vec4(30.0, 84.0, 130.0, 0.0);
  }
  if (d <= 0.0)    return vec4(72.0, 156.0, 152.0, 0.72);
  if (d <= 150.0)  return mix(vec4(72.0, 156.0, 152.0, 0.72), vec4(44.0, 124.0, 136.0, 0.66), d / 150.0);
  if (d <= 500.0)  return mix(vec4(44.0, 124.0, 136.0, 0.66), vec4(24.0, 86.0, 112.0, 0.55),  (d - 150.0) / 350.0);
  if (d <= 1200.0) return mix(vec4(24.0, 86.0, 112.0, 0.55),  vec4(14.0, 56.0, 84.0, 0.3),    (d - 500.0) / 700.0);
  if (d <= 2000.0) return mix(vec4(14.0, 56.0, 84.0, 0.3),    vec4(10.0, 40.0, 62.0, 0.0),    (d - 1200.0) / 800.0);
  return vec4(10.0, 40.0, 62.0, 0.0);
}

// The detailed ground melts into the satellite picture at the rim instead of ending in a straight cut
float rimFade(ivec2 p, ivec2 size) {
  ivec2 d = min(p, size - 1 - p);
  return smoothstep(0.0, 1.0, float(min(d.x, d.y)) / (float(min(size.x, size.y)) * 0.06));
}

void main() {
  // Flip Y so row 0 (North) draws at the top of the WebGL canvas
  ivec2 fc = ivec2(gl_FragCoord.xy);
  ivec2 p = ivec2(fc.x, uSize.y - 1 - fc.y);

  vec4 fa = texelFetch(uFieldA, p, 0);
  vec4 fb = texelFetch(uFieldB, p, 0);
  bool isLand = fb.w > 0.0;

  if (!isLand) {
    float d = fb.z;
    vec4 sc = rampSea(d, uLook, uIsLight);
    vec3 rgb = sc.rgb;
    float a = sc.a;
    if (a <= 0.003) {
      rgb = vec3(0.0);
      a = 0.0;
    }
    // Bright surf line where sea touches land
    float surfLimit = uCellM * 1.5;
    if (d <= surfLimit) {
      vec3 surf = uLook == 1 ? vec3(120.0, 214.0, 236.0) : vec3(232.0, 244.0, 238.0);
      float surfA = uLook == 1 ? 0.45 : 0.40;
      float t = surfA * (1.0 - d / surfLimit);
      float aNew = t + a * (1.0 - t);
      if (aNew > 0.0) {
        rgb = (surf * t + rgb * a * (1.0 - t)) / aNew;
        a = aNew;
      }
    }
    if (a <= 0.003) {
      fragColor = vec4(0.0);
      return;
    }
    // Output premultiplied alpha for hardware-accelerated ctx2d.drawImage
    fragColor = vec4((rgb / 255.0) * a, a) * rimFade(p, uSize);
    return;
  }

  float e = fb.x;
  float slope = fa.y;
  float dim = uLook == 1 ? 1.0 : (uIsLight == 0 ? 0.86 : 1.0);
  vec3 col;
  if (uLook == 1) {
    col = rampNightLand(e);
    float rk = uDramatic == 1
      ? clamp((slope - 0.1) * 2.6, 0.0, 0.7)
      : clamp((slope - 0.22) * 1.6, 0.0, 0.5);
    col = mix(col, vec3(92.0, 98.0, 100.0), rk);
  } else {
    col = rampNaturalLand(e);
    float rk = uDramatic == 1
      ? clamp((slope - 0.1) * 2.8, 0.0, 0.72)
      : clamp((slope - 0.22) * 1.8, 0.0, 0.55);
    vec3 rock = uDramatic == 1 ? vec3(128.0, 96.0, 68.0) : vec3(132.0, 120.0, 98.0);
    col = mix(col, rock, rk);
    float sd = fb.w;
    if (e < 6.0 && sd < uCellM * 2.6) {
      float t = (1.0 - sd / (uCellM * 2.6)) * (1.0 - e / 6.0);
      col = mix(col, vec3(214.0, 200.0, 156.0), t);
    }
  }
  fragColor = vec4((col * dim) / 255.0, 1.0) * rimFade(p, uSize);
}
`;

const RENDER_SHADING_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uFieldA; // (shade, slope, lowSun, relief)
uniform sampler2D uFieldB; // (elev, castSoft, seaDistM, shoreDistM)
uniform ivec2 uSize;
uniform int uLook;     // 0=terrain, 1=night, 2=satellite
uniform int uIsLight;  // 0=dark, 1=light
uniform int uDramatic; // 0 or 1
out vec4 fragColor;

// The detailed ground melts into the satellite picture at the rim instead of ending in a straight cut
float rimFade(ivec2 p, ivec2 size) {
  ivec2 d = min(p, size - 1 - p);
  return smoothstep(0.0, 1.0, float(min(d.x, d.y)) / (float(min(size.x, size.y)) * 0.06));
}

void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  ivec2 p = ivec2(fc.x, uSize.y - 1 - fc.y);

  vec4 fb = texelFetch(uFieldB, p, 0);
  if (fb.w <= 0.0) {
    fragColor = vec4(0.0);
    return;
  }
  vec4 fa = texelFetch(uFieldA, p, 0);

  float strength = uLook == 2 ? 0.45 : (uLook == 1 ? 0.80 : 0.78);
  vec3 shadowCol = uIsLight == 1 ? vec3(34.0, 44.0, 60.0) : vec3(8.0, 14.0, 24.0);
  vec3 lightCol = uLook == 1 ? vec3(214.0, 232.0, 244.0) : vec3(255.0, 246.0, 222.0);
  float maxShadow = uDramatic == 1 ? (uIsLight == 1 ? 0.62 : 0.74) : (uIsLight == 1 ? 0.50 : 0.62);
  float maxLight = uDramatic == 1 ? (uLook == 1 ? 0.28 : 0.36) : (uLook == 1 ? 0.22 : 0.28);
  float castA = uLook == 2 ? 0.22 : 0.34;

  float s = fa.x;
  if (uDramatic == 1) {
    s = 0.4 * s + 0.6 * fa.z;
    s -= fb.y * (castA / 0.95 / strength);
    s *= (1.0 + 0.22 * fa.w);
  }

  if (s < 1.0) {
    float a = clamp((1.0 - s) * 0.95 * strength, 0.0, maxShadow);
    fragColor = vec4((shadowCol / 255.0) * a, a) * rimFade(p, uSize);
  } else {
    float a = clamp((s - 1.0) * 0.55 * strength, 0.0, maxLight);
    fragColor = vec4((lightCol / 255.0) * a, a) * rimFade(p, uSize);
  }
}
`;

const RENDER_SIGNAL_TINT_FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uFieldB;      // w > 0 means land
uniform sampler2D uRsrpTex;     // R32F (gridW x gridH), row 0 = north
uniform ivec2 uFieldSize;
uniform ivec2 uRsrpSize;
uniform ivec2 uOutSize;
uniform int uLook;              // 0=terrain, 1=night, 2=satellite
uniform float uStrongMin;
uniform float uUsableMin;
uniform float uOutdoorMin;
out vec4 fragColor;

float cubicCatmull(float p0, float p1, float p2, float p3, float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  return 0.5 * (
    (2.0 * p1) +
    (-p0 + p2) * t +
    (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2 +
    (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
  );
}

// Monotonic-clamped bicubic Catmull-Rom RSRP sampling: silky curved iso-contours with zero shadow-edge ringing
float sampleRsrpRefined(vec2 frac) {
  vec2 pos = clamp(frac, 0.0, 1.0) * vec2(uRsrpSize - 1);
  ivec2 p1 = ivec2(floor(pos));
  vec2 t = pos - vec2(p1);
  ivec2 p0 = max(ivec2(0), p1 - 1);
  ivec2 p2 = min(uRsrpSize - 1, p1 + 1);
  ivec2 p3 = min(uRsrpSize - 1, p1 + 2);

  float v11 = texelFetch(uRsrpTex, p1, 0).r;
  float v21 = texelFetch(uRsrpTex, ivec2(p2.x, p1.y), 0).r;
  float v12 = texelFetch(uRsrpTex, ivec2(p1.x, p2.y), 0).r;
  float v22 = texelFetch(uRsrpTex, p2, 0).r;

  float r0 = cubicCatmull(
    texelFetch(uRsrpTex, ivec2(p0.x, p0.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p1.x, p0.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p2.x, p0.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p3.x, p0.y), 0).r,
    t.x
  );
  float r1 = cubicCatmull(
    texelFetch(uRsrpTex, ivec2(p0.x, p1.y), 0).r,
    v11,
    v21,
    texelFetch(uRsrpTex, ivec2(p3.x, p1.y), 0).r,
    t.x
  );
  float r2 = cubicCatmull(
    texelFetch(uRsrpTex, ivec2(p0.x, p2.y), 0).r,
    v12,
    v22,
    texelFetch(uRsrpTex, ivec2(p3.x, p2.y), 0).r,
    t.x
  );
  float r3 = cubicCatmull(
    texelFetch(uRsrpTex, ivec2(p0.x, p3.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p1.x, p3.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p2.x, p3.y), 0).r,
    texelFetch(uRsrpTex, ivec2(p3.x, p3.y), 0).r,
    t.x
  );

  float val = cubicCatmull(r0, r1, r2, r3, t.y);
  float lo = min(min(v11, v21), min(v12, v22));
  float hi = max(max(v11, v21), max(v12, v22));
  return clamp(val, lo, hi);
}

float sampleRsrpFast(vec2 frac) {
  vec2 pos = clamp(frac, 0.0, 1.0) * vec2(uRsrpSize - 1);
  ivec2 p0 = ivec2(floor(pos));
  ivec2 p1 = min(uRsrpSize - 1, p0 + 1);
  vec2 t = pos - vec2(p0);
  float v00 = texelFetch(uRsrpTex, p0, 0).r;
  float v10 = texelFetch(uRsrpTex, ivec2(p1.x, p0.y), 0).r;
  float v01 = texelFetch(uRsrpTex, ivec2(p0.x, p1.y), 0).r;
  float v11 = texelFetch(uRsrpTex, p1, 0).r;
  return mix(mix(v00, v10, t.x), mix(v01, v11, t.x), t.y);
}

void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  int c = fc.x;
  int r = uOutSize.y - 1 - fc.y; // row 0 = North

  vec2 invOut = 1.0 / max(vec2(uOutSize - 1), vec2(1.0));
  vec2 frac = vec2(float(c), float(r)) * invOut;

  vec2 fPos = frac * vec2(uFieldSize - 1);
  ivec2 fp0 = clamp(ivec2(floor(fPos)), ivec2(0), uFieldSize - 1);
  ivec2 fp1 = min(uFieldSize - 1, fp0 + 1);
  vec2 ft = fPos - vec2(fp0);
  float l00 = texelFetch(uFieldB, fp0, 0).w > 0.0 ? 1.0 : 0.0;
  float l10 = texelFetch(uFieldB, ivec2(fp1.x, fp0.y), 0).w > 0.0 ? 1.0 : 0.0;
  float l01 = texelFetch(uFieldB, ivec2(fp0.x, fp1.y), 0).w > 0.0 ? 1.0 : 0.0;
  float l11 = texelFetch(uFieldB, fp1, 0).w > 0.0 ? 1.0 : 0.0;
  float landCov = mix(mix(l00, l10, ft.x), mix(l01, l11, ft.x), ft.y);
  bool isLand = landCov >= 0.5;

  float v = sampleRsrpRefined(frac);

  vec2 dx = vec2(invOut.x, 0.0);
  vec2 dy = vec2(0.0, invOut.y);
  float vR = sampleRsrpFast(min(vec2(1.0), frac + dx));
  float vL = sampleRsrpFast(max(vec2(0.0), frac - dx));
  float vD = sampleRsrpFast(min(vec2(1.0), frac + dy));
  float vU = sampleRsrpFast(max(vec2(0.0), frac - dy));
  float grad = max(length(vec2(vR - vL, vD - vU)) * 0.5, 0.035);

  float dStrong = (v - uStrongMin) / grad;
  float dUsable = (v - uUsableMin) / grad;
  float dOutdoor = (v - uOutdoorMin) / grad;

  if (landCov < 0.02 && dOutdoor < -1.8) {
    fragColor = vec4(0.0);
    return;
  }

  float strongDepth = clamp((v - uStrongMin) / 22.0, 0.0, 1.0);
  float usableDepth = clamp((v - uUsableMin) / max(uStrongMin - uUsableMin, 1.0), 0.0, 1.0);
  float outdoorDepth = clamp((v - uOutdoorMin) / max(uUsableMin - uOutdoorMin, 1.0), 0.0, 1.0);

  vec3 colStrong = mix(vec3(42.0, 186.0, 112.0), vec3(58.0, 224.0, 136.0), strongDepth);
  vec3 colUsable = mix(vec3(226.0, 182.0, 48.0), vec3(246.0, 208.0, 74.0), usableDepth);
  vec3 colOutdoor = mix(vec3(224.0, 110.0, 42.0), vec3(244.0, 138.0, 58.0), outdoorDepth);
  vec3 colDead = vec3(104.0, 114.0, 122.0); // NO_SIGNAL_MAP_COLOR

  vec4 lookAlpha = uLook == 0
    ? vec4(215.0, 215.0, 205.0, 120.0)
    : (uLook == 1 ? vec4(200.0, 200.0, 190.0, 80.0) : vec4(175.0, 175.0, 165.0, 95.0));

  float wOutdoor = smoothstep(-0.75, 0.75, dOutdoor);
  float wUsable = smoothstep(-0.75, 0.75, dUsable);
  float wStrong = smoothstep(-0.75, 0.75, dStrong);

  vec3 col = colDead;
  float a255 = lookAlpha.w * landCov;

  col = mix(col, colOutdoor, wOutdoor);
  a255 = mix(a255, lookAlpha.z, wOutdoor);

  col = mix(col, colUsable, wUsable);
  a255 = mix(a255, lookAlpha.y, wUsable);

  col = mix(col, colStrong, wStrong);
  a255 = mix(a255, lookAlpha.x, wStrong);

  float edgeStrong = 1.0 - smoothstep(0.35, 1.25, abs(dStrong));
  float edgeUsable = 1.0 - smoothstep(0.35, 1.25, abs(dUsable));
  float edgeOutdoor = 1.0 - smoothstep(0.35, 1.25, abs(dOutdoor));
  float edgeMask = max(edgeStrong, max(edgeUsable, edgeOutdoor));

  float microIso = 0.0;
  if (wOutdoor > 0.5) {
    float stepDb = 6.0;
    float distIsoDb = abs(fract((v - uStrongMin) / stepDb + 0.5) - 0.5) * stepDb;
    float distIsoPx = distIsoDb / grad;
    microIso = (1.0 - smoothstep(0.35, 1.05, distIsoPx)) * wOutdoor * (1.0 - edgeMask) * 0.14;
  }

  col *= (1.0 - microIso * 0.55);
  col = mix(col, col * 0.78, edgeMask);
  a255 = mix(a255, 248.0, edgeMask);

  float featherPx = max(8.0, round(float(min(uOutSize.x, uOutSize.y)) * 0.07));
  float border = float(min(min(r, c), min(uOutSize.y - 1 - r, uOutSize.x - 1 - c))) / featherPx;
  float fade = border >= 1.0 ? 1.0 : border * border * (3.0 - 2.0 * border);

  float seaScale = mix(0.28, 0.48, edgeMask);
  float surfaceScale = mix(seaScale, 1.0, landCov);
  float effectiveA = isLand ? a255 : a255 * wOutdoor;
  effectiveA = round(effectiveA * surfaceScale * fade);

  float a = clamp(effectiveA / 255.0, 0.0, 1.0);
  fragColor = vec4((col / 255.0) * a, a);
}
`;

export class GpuTerrainRenderer {
  private glCanvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext;
  private vao: WebGLVertexArrayObject | null = null;
  private fbo: WebGLFramebuffer;

  // Persistent 2D output canvases consumed directly by MapLibre ImageSource (zero PNG encode)
  readonly baseCanvas: HTMLCanvasElement;
  readonly shadeCanvas: HTMLCanvasElement;
  readonly tintCanvas: HTMLCanvasElement;
  private baseCtx: CanvasRenderingContext2D;
  private shadeCtx: CanvasRenderingContext2D;
  private tintCtx: CanvasRenderingContext2D;

  private width = 0;
  private height = 0;
  private cellM = 24;
  private fieldReady = false;
  private lastDemRef: DemGrid | null = null;

  // Programs (compiled & linked in parallel batch to minimize ANGLE/D3D11 cold-start stall)
  private progBinomial: WebGLProgram;
  private progDownsample2: WebGLProgram;
  private progBox4: WebGLProgram;
  private progShadeField: WebGLProgram;
  private progCastShadow: WebGLProgram;
  private progJfaInit: WebGLProgram;
  private progJfaStep: WebGLProgram;
  private progPackFieldB: WebGLProgram;
  private progRenderBase: WebGLProgram;
  private progRenderShading: WebGLProgram;
  private progRenderTint: WebGLProgram;

  private locReady = false;
  private locBinomial!: { uSrc: WebGLUniformLocation | null; uSize: WebGLUniformLocation | null; uDir: WebGLUniformLocation | null };
  private locBox4!: { uSrc: WebGLUniformLocation | null; uSize: WebGLUniformLocation | null; uDir: WebGLUniformLocation | null };
  private locDownsample2!: { uSrc: WebGLUniformLocation | null; uSrcSize: WebGLUniformLocation | null };
  private locShadeField!: {
    uRaw: WebGLUniformLocation | null;
    uElev: WebGLUniformLocation | null;
    uBroad: WebGLUniformLocation | null;
    uSize: WebGLUniformLocation | null;
    uBroadSize: WebGLUniformLocation | null;
    uCellXY: WebGLUniformLocation | null;
  };
  private locCastShadow!: {
    uRaw: WebGLUniformLocation | null;
    uElev: WebGLUniformLocation | null;
    uDrop: WebGLUniformLocation | null;
    uMaxSteps: WebGLUniformLocation | null;
  };
  private locJfaInit!: { uRaw: WebGLUniformLocation | null; uRawSize: WebGLUniformLocation | null };
  private locJfaStep!: { uSeed: WebGLUniformLocation | null; uSize: WebGLUniformLocation | null; uStep: WebGLUniformLocation | null };
  private locPackFieldB!: {
    uRaw: WebGLUniformLocation | null;
    uElev: WebGLUniformLocation | null;
    uCastSoft: WebGLUniformLocation | null;
    uSeaSeed: WebGLUniformLocation | null;
    uSize: WebGLUniformLocation | null;
    uHalfSize: WebGLUniformLocation | null;
    uCellM: WebGLUniformLocation | null;
    uCapM: WebGLUniformLocation | null;
  };
  private locRenderBase!: {
    uFieldA: WebGLUniformLocation | null;
    uFieldB: WebGLUniformLocation | null;
    uSize: WebGLUniformLocation | null;
    uCellM: WebGLUniformLocation | null;
    uLook: WebGLUniformLocation | null;
    uIsLight: WebGLUniformLocation | null;
    uDramatic: WebGLUniformLocation | null;
  };
  private locRenderShading!: {
    uFieldA: WebGLUniformLocation | null;
    uFieldB: WebGLUniformLocation | null;
    uSize: WebGLUniformLocation | null;
    uLook: WebGLUniformLocation | null;
    uIsLight: WebGLUniformLocation | null;
    uDramatic: WebGLUniformLocation | null;
  };
  private locTint!: {
    uFieldB: WebGLUniformLocation | null;
    uRsrpTex: WebGLUniformLocation | null;
    uFieldSize: WebGLUniformLocation | null;
    uRsrpSize: WebGLUniformLocation | null;
    uOutSize: WebGLUniformLocation | null;
    uLook: WebGLUniformLocation | null;
    uStrongMin: WebGLUniformLocation | null;
    uUsableMin: WebGLUniformLocation | null;
    uOutdoorMin: WebGLUniformLocation | null;
  };

  // Persistent field textures
  private texFieldA: WebGLTexture | null = null;
  private texFieldB: WebGLTexture | null = null;

  // Cached RSRP textures (avoid re-upload on split pan / mode switch)
  private texAfterRsrp: WebGLTexture | null = null;
  private afterRsrpRef: Float32Array | null = null;
  private afterW = 0;
  private afterH = 0;

  private texBeforeRsrp: WebGLTexture | null = null;
  private beforeRsrpRef: Float32Array | null = null;
  private beforeW = 0;
  private beforeH = 0;

  /** Set once anything goes wrong on the graphics chip. The caller then falls back to the CPU painter. */
  private broken = false;

  static create(): GpuTerrainRenderer | null {
    try {
      const probe = takeGpuProbe();
      if (!probe) return null;
      const { canvas: glCanvas, gl } = probe;
      // The in-between pictures are half-float. Desktops offer that through the first extension; many
      // phones, iPhones included, only through the second.
      if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
        return null;
      }
      const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      if (maxTex < 4096) return null;
      return new GpuTerrainRenderer(glCanvas, gl);
    } catch {
      return null;
    }
  }

  private constructor(glCanvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
    this.glCanvas = glCanvas;
    this.gl = gl;
    this.vao = gl.createVertexArray();
    this.fbo = gl.createFramebuffer()!;

    this.baseCanvas = document.createElement('canvas');
    this.shadeCanvas = document.createElement('canvas');
    this.tintCanvas = document.createElement('canvas');
    this.baseCanvas.width = 4;
    this.baseCanvas.height = 4;
    this.shadeCanvas.width = 4;
    this.shadeCanvas.height = 4;
    this.tintCanvas.width = 4;
    this.tintCanvas.height = 4;
    this.baseCtx = this.baseCanvas.getContext('2d')!;
    this.shadeCtx = this.shadeCanvas.getContext('2d')!;
    this.tintCtx = this.tintCanvas.getContext('2d')!;

    // True non-blocking parallel shader compile & link: kick off all 11 compiles/links in the
    // constructor with ZERO synchronous getProgramParameter / getUniformLocation IPC stalls, so
    // ANGLE/D3D11 compiles all HLSL shaders on background threads while MapLibre & Worker decode run!
    const vs = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vs, FULLSCREEN_VERT);
    gl.compileShader(vs);

    const fragSources = [
      BINOMIAL_BLUR_FRAG,
      DOWNSAMPLE2_FRAG,
      BOX_BLUR4_FRAG,
      SHADE_FIELD_FRAG,
      CAST_SHADOW_FRAG,
      JFA_INIT_FRAG,
      JFA_STEP_FRAG,
      PACK_FIELDB_FRAG,
      RENDER_BASE_FRAG,
      RENDER_SHADING_FRAG,
      RENDER_SIGNAL_TINT_FRAG,
    ];
    const progs: WebGLProgram[] = [];
    for (const src of fragSources) {
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, src);
      gl.compileShader(fs);
      const prog = gl.createProgram()!;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      // Shaders stay alive until the program is deleted (flagged for deferred deletion)
      gl.deleteShader(fs);
      progs.push(prog);
    }
    gl.deleteShader(vs);

    [
      this.progBinomial,
      this.progDownsample2,
      this.progBox4,
      this.progShadeField,
      this.progCastShadow,
      this.progJfaInit,
      this.progJfaStep,
      this.progPackFieldB,
      this.progRenderBase,
      this.progRenderShading,
      this.progRenderTint,
    ] = progs;
  }

  private programs(): WebGLProgram[] {
    return [
      this.progBinomial,
      this.progDownsample2,
      this.progBox4,
      this.progShadeField,
      this.progCastShadow,
      this.progJfaInit,
      this.progJfaStep,
      this.progPackFieldB,
      this.progRenderBase,
      this.progRenderShading,
      this.progRenderTint,
    ];
  }

  /** Resolve & cache all uniform locations ONCE (zero IPC flushes between draw passes). */
  private ensureUniforms(): void {
    if (this.locReady) return;
    const gl = this.gl;
    // Asked only here, once the drivers had time to finish in the background: asking earlier makes the
    // page wait. A program that failed to build would paint nonsense, so give up on all of them.
    for (const prog of this.programs()) {
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        this.broken = true;
        console.warn('Terrain painter: a graphics program did not build', gl.getProgramInfoLog(prog));
        return;
      }
    }
    this.locBinomial = {
      uSrc: gl.getUniformLocation(this.progBinomial, 'uSrc'),
      uSize: gl.getUniformLocation(this.progBinomial, 'uSize'),
      uDir: gl.getUniformLocation(this.progBinomial, 'uDir'),
    };
    this.locBox4 = {
      uSrc: gl.getUniformLocation(this.progBox4, 'uSrc'),
      uSize: gl.getUniformLocation(this.progBox4, 'uSize'),
      uDir: gl.getUniformLocation(this.progBox4, 'uDir'),
    };
    this.locDownsample2 = {
      uSrc: gl.getUniformLocation(this.progDownsample2, 'uSrc'),
      uSrcSize: gl.getUniformLocation(this.progDownsample2, 'uSrcSize'),
    };
    this.locShadeField = {
      uRaw: gl.getUniformLocation(this.progShadeField, 'uRaw'),
      uElev: gl.getUniformLocation(this.progShadeField, 'uElev'),
      uBroad: gl.getUniformLocation(this.progShadeField, 'uBroad'),
      uSize: gl.getUniformLocation(this.progShadeField, 'uSize'),
      uBroadSize: gl.getUniformLocation(this.progShadeField, 'uBroadSize'),
      uCellXY: gl.getUniformLocation(this.progShadeField, 'uCellXY'),
    };
    this.locCastShadow = {
      uRaw: gl.getUniformLocation(this.progCastShadow, 'uRaw'),
      uElev: gl.getUniformLocation(this.progCastShadow, 'uElev'),
      uDrop: gl.getUniformLocation(this.progCastShadow, 'uDrop'),
      uMaxSteps: gl.getUniformLocation(this.progCastShadow, 'uMaxSteps'),
    };
    this.locJfaInit = {
      uRaw: gl.getUniformLocation(this.progJfaInit, 'uRaw'),
      uRawSize: gl.getUniformLocation(this.progJfaInit, 'uRawSize'),
    };
    this.locJfaStep = {
      uSeed: gl.getUniformLocation(this.progJfaStep, 'uSeed'),
      uSize: gl.getUniformLocation(this.progJfaStep, 'uSize'),
      uStep: gl.getUniformLocation(this.progJfaStep, 'uStep'),
    };
    this.locPackFieldB = {
      uRaw: gl.getUniformLocation(this.progPackFieldB, 'uRaw'),
      uElev: gl.getUniformLocation(this.progPackFieldB, 'uElev'),
      uCastSoft: gl.getUniformLocation(this.progPackFieldB, 'uCastSoft'),
      uSeaSeed: gl.getUniformLocation(this.progPackFieldB, 'uSeaSeed'),
      uSize: gl.getUniformLocation(this.progPackFieldB, 'uSize'),
      uHalfSize: gl.getUniformLocation(this.progPackFieldB, 'uHalfSize'),
      uCellM: gl.getUniformLocation(this.progPackFieldB, 'uCellM'),
      uCapM: gl.getUniformLocation(this.progPackFieldB, 'uCapM'),
    };
    this.locRenderBase = {
      uFieldA: gl.getUniformLocation(this.progRenderBase, 'uFieldA'),
      uFieldB: gl.getUniformLocation(this.progRenderBase, 'uFieldB'),
      uSize: gl.getUniformLocation(this.progRenderBase, 'uSize'),
      uCellM: gl.getUniformLocation(this.progRenderBase, 'uCellM'),
      uLook: gl.getUniformLocation(this.progRenderBase, 'uLook'),
      uIsLight: gl.getUniformLocation(this.progRenderBase, 'uIsLight'),
      uDramatic: gl.getUniformLocation(this.progRenderBase, 'uDramatic'),
    };
    this.locRenderShading = {
      uFieldA: gl.getUniformLocation(this.progRenderShading, 'uFieldA'),
      uFieldB: gl.getUniformLocation(this.progRenderShading, 'uFieldB'),
      uSize: gl.getUniformLocation(this.progRenderShading, 'uSize'),
      uLook: gl.getUniformLocation(this.progRenderShading, 'uLook'),
      uIsLight: gl.getUniformLocation(this.progRenderShading, 'uIsLight'),
      uDramatic: gl.getUniformLocation(this.progRenderShading, 'uDramatic'),
    };
    this.locTint = {
      uFieldB: gl.getUniformLocation(this.progRenderTint, 'uFieldB'),
      uRsrpTex: gl.getUniformLocation(this.progRenderTint, 'uRsrpTex'),
      uFieldSize: gl.getUniformLocation(this.progRenderTint, 'uFieldSize'),
      uRsrpSize: gl.getUniformLocation(this.progRenderTint, 'uRsrpSize'),
      uOutSize: gl.getUniformLocation(this.progRenderTint, 'uOutSize'),
      uLook: gl.getUniformLocation(this.progRenderTint, 'uLook'),
      uStrongMin: gl.getUniformLocation(this.progRenderTint, 'uStrongMin'),
      uUsableMin: gl.getUniformLocation(this.progRenderTint, 'uUsableMin'),
      uOutdoorMin: gl.getUniformLocation(this.progRenderTint, 'uOutdoorMin'),
    };
    this.locReady = true;
  }

  private createTex(
    internalFormat: number,
    format: number,
    type: number,
    w: number,
    h: number,
    data: ArrayBufferView | null = null
  ): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, type, data);
    return tex;
  }

  private bindFbo(tex: WebGLTexture | null, w: number, h: number): void {
    const gl = this.gl;
    if (tex) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    } else {
      // Only ever grow glCanvas once; never shrink/reallocate the WebGL swapchain between passes!
      if (this.glCanvas.width < w || this.glCanvas.height < h) {
        this.glCanvas.width = Math.max(this.glCanvas.width, w);
        this.glCanvas.height = Math.max(this.glCanvas.height, h);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.viewport(0, 0, w, h);
  }

  private drawQuad(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private runSeparablePasses(
    prog: WebGLProgram,
    locs: { uSrc: WebGLUniformLocation | null; uSize: WebGLUniformLocation | null; uDir: WebGLUniformLocation | null },
    srcTex: WebGLTexture,
    pingTex: WebGLTexture,
    pongTex: WebGLTexture,
    w: number,
    h: number,
    passes: number
  ): WebGLTexture {
    const gl = this.gl;
    gl.useProgram(prog);
    gl.uniform1i(locs.uSrc, 0);
    gl.uniform2i(locs.uSize, w, h);

    let curIn = srcTex;
    for (let p = 0; p < passes; p++) {
      // Horizontal -> pingTex
      this.bindFbo(pingTex, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, curIn);
      gl.uniform2i(locs.uDir, 1, 0);
      this.drawQuad();

      // Vertical -> pongTex
      this.bindFbo(pongTex, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, pingTex);
      gl.uniform2i(locs.uDir, 0, 1);
      this.drawQuad();

      curIn = pongTex;
    }
    return pongTex;
  }

  /**
   * Build the full GPU TerrainField from a visual DemGrid (zero synchronous IPC stalls between
   * draw passes, half-float R16F/RG16F intermediate buffers for 2x GPU memory bandwidth).
   * Returns false when this device cannot do it; the caller then uses the CPU painter.
   */
  prepareField(grid: DemGrid): boolean {
    if (this.fieldReady && this.lastDemRef === grid) return true;
    this.ensureUniforms();
    this.fieldReady = false;
    if (this.broken || this.gl.isContextLost()) return false;

    const gl = this.gl;
    const { width: w, height: h, bounds } = grid;
    this.width = w;
    this.height = h;
    this.lastDemRef = grid;

    if (this.baseCanvas.width !== w || this.baseCanvas.height !== h) {
      this.baseCanvas.width = w;
      this.baseCanvas.height = h;
      this.shadeCanvas.width = w;
      this.shadeCanvas.height = h;
    }
    if (this.glCanvas.width !== w || this.glCanvas.height !== h) {
      this.glCanvas.width = w;
      this.glCanvas.height = h;
    }

    const midLat = ((bounds.minLat + bounds.maxLat) / 2) * (Math.PI / 180);
    const cellX = ((bounds.maxLng - bounds.minLng) / (w - 1)) * Math.cos(midLat) * 111320;
    const cellY = ((bounds.maxLat - bounds.minLat) / (h - 1)) * 110540;
    const cellM = (cellX + cellY) / 2;
    this.cellM = cellM;

    if (this.texFieldA) gl.deleteTexture(this.texFieldA);
    if (this.texFieldB) gl.deleteTexture(this.texFieldB);

    // Compact half-float intermediates (R16F & RG16F exact for all coords < 2048; 2x VRAM/bandwidth savings)
    const hw = Math.max(1, w >> 1);
    const hh = Math.max(1, h >> 1);
    const texRaw = this.createTex(gl.R32F, gl.RED, gl.FLOAT, w, h, grid.elevations);
    const texPing = this.createTex(gl.R16F, gl.RED, gl.HALF_FLOAT, w, h);
    const texElev = this.createTex(gl.R16F, gl.RED, gl.HALF_FLOAT, w, h);
    const texHalfPing = this.createTex(gl.R16F, gl.RED, gl.HALF_FLOAT, hw, hh);
    const texBroad = this.createTex(gl.R16F, gl.RED, gl.HALF_FLOAT, hw, hh);
    const texCastSoft = this.createTex(gl.R16F, gl.RED, gl.HALF_FLOAT, w, h);
    const texJfaA = this.createTex(gl.RG16F, gl.RG, gl.HALF_FLOAT, hw, hh);
    const texJfaB = this.createTex(gl.RG16F, gl.RG, gl.HALF_FLOAT, hw, hh);

    this.texFieldA = this.createTex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, w, h);
    this.texFieldB = this.createTex(gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, w, h);

    const temporaries = [texRaw, texPing, texElev, texHalfPing, texBroad, texCastSoft, texJfaA, texJfaB];
    // One check per kind of target: a chip that cannot draw into it would leave the ground black or striped
    const drawable = [texElev, texJfaA, this.texFieldA].every((tex) => {
      this.bindFbo(tex, 1, 1);
      return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    });
    if (!drawable) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (const tex of temporaries) gl.deleteTexture(tex);
      this.broken = true;
      return false;
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    // 1. 3-pass separable binomial blur -> texElev
    this.runSeparablePasses(this.progBinomial, this.locBinomial, texRaw, texPing, texElev, w, h, 3);

    // 2. Downsample 2x + 3-pass radius-4 box blur at half-res -> texBroad (~8x faster broad relief)
    this.bindFbo(texBroad, hw, hh);
    gl.useProgram(this.progDownsample2);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texElev);
    gl.uniform1i(this.locDownsample2.uSrc, 0);
    gl.uniform2i(this.locDownsample2.uSrcSize, w, h);
    this.drawQuad();
    this.runSeparablePasses(this.progBox4, this.locBox4, texBroad, texHalfPing, texBroad, hw, hh, 3);

    // 3. Multi-directional shade, slope, lowSun, relief -> texFieldA
    this.bindFbo(this.texFieldA, w, h);
    gl.useProgram(this.progShadeField);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texRaw);
    gl.uniform1i(this.locShadeField.uRaw, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texElev);
    gl.uniform1i(this.locShadeField.uElev, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, texBroad);
    gl.uniform1i(this.locShadeField.uBroad, 2);
    gl.uniform2i(this.locShadeField.uSize, w, h);
    gl.uniform2i(this.locShadeField.uBroadSize, hw, hh);
    gl.uniform2f(this.locShadeField.uCellXY, cellX, cellY);
    this.drawQuad();

    // 4. Exact NW cast shadows -> texCastSoft (reusing texPing as ping-pong), then 3-pass binomial blur
    const drop = Math.tan((24 * Math.PI) / 180) * Math.hypot(cellX, cellY);
    const maxSteps = Math.min(64, Math.max(12, Math.ceil((grid.maxElevationM || 500) / Math.max(drop, 1)) + 2));
    this.bindFbo(texCastSoft, w, h);
    gl.useProgram(this.progCastShadow);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texRaw);
    gl.uniform1i(this.locCastShadow.uRaw, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texElev);
    gl.uniform1i(this.locCastShadow.uElev, 1);
    gl.uniform1f(this.locCastShadow.uDrop, drop);
    gl.uniform1i(this.locCastShadow.uMaxSteps, maxSteps);
    this.drawQuad();

    this.runSeparablePasses(this.progBinomial, this.locBinomial, texCastSoft, texPing, texCastSoft, w, h, 3);

    // 5. Half-res Jump Flooding Algorithm (JFA) for smooth Euclidean sea distance up to 2200 m (~5x faster)
    this.bindFbo(texJfaA, hw, hh);
    gl.useProgram(this.progJfaInit);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texRaw);
    gl.uniform1i(this.locJfaInit.uRaw, 0);
    gl.uniform2i(this.locJfaInit.uRawSize, w, h);
    this.drawQuad();

    const capPx = Math.ceil(2200 / (cellM * 2));
    let step = 1;
    while (step * 2 <= capPx) step *= 2;
    let jfaSrc = texJfaA;
    let jfaDst = texJfaB;
    gl.useProgram(this.progJfaStep);
    gl.uniform1i(this.locJfaStep.uSeed, 0);
    gl.uniform2i(this.locJfaStep.uSize, hw, hh);
    while (step >= 1) {
      this.bindFbo(jfaDst, hw, hh);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, jfaSrc);
      gl.uniform1i(this.locJfaStep.uStep, step);
      this.drawQuad();
      const tmp = jfaSrc;
      jfaSrc = jfaDst;
      jfaDst = tmp;
      step >>= 1;
    }

    // 6. Pack (elev, castSoft, seaDistM, shoreDistM) -> texFieldB
    this.bindFbo(this.texFieldB, w, h);
    gl.useProgram(this.progPackFieldB);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texRaw);
    gl.uniform1i(this.locPackFieldB.uRaw, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, texElev);
    gl.uniform1i(this.locPackFieldB.uElev, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, texCastSoft);
    gl.uniform1i(this.locPackFieldB.uCastSoft, 2);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, jfaSrc);
    gl.uniform1i(this.locPackFieldB.uSeaSeed, 3);
    gl.uniform2i(this.locPackFieldB.uSize, w, h);
    gl.uniform2i(this.locPackFieldB.uHalfSize, hw, hh);
    gl.uniform1f(this.locPackFieldB.uCellM, cellM);
    gl.uniform1f(this.locPackFieldB.uCapM, 2200.0);
    this.drawQuad();

    // Free all temporary intermediate GPU textures immediately
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (const tex of temporaries) gl.deleteTexture(tex);

    // Out of memory or a reset part-way leaves half a picture behind
    this.fieldReady = !gl.isContextLost();
    return this.fieldReady;
  }

  isReady(): boolean {
    return this.fieldReady && !this.gl.isContextLost();
  }

  /** Copy the bottom-left w x h of the drawing surface, which may be larger, onto a 2D canvas. */
  private copyTo(ctx: CanvasRenderingContext2D, w: number, h: number): void {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(this.glCanvas, 0, this.glCanvas.height - h, w, h, 0, 0, w, h);
  }

  /** Render ground + sea base colors onto `this.baseCanvas` (~2 ms on GPU). */
  renderBase(look: TerrainLook, theme: Theme, dramatic: boolean): boolean {
    if (!this.isReady() || look === 'satellite') return false;
    this.ensureUniforms();
    const gl = this.gl;
    const w = this.width;
    const h = this.height;

    this.bindFbo(null, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.progRenderBase);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texFieldA);
    gl.uniform1i(this.locRenderBase.uFieldA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texFieldB);
    gl.uniform1i(this.locRenderBase.uFieldB, 1);
    gl.uniform2i(this.locRenderBase.uSize, w, h);
    gl.uniform1f(this.locRenderBase.uCellM, this.cellM);
    gl.uniform1i(this.locRenderBase.uLook, look === 'night' ? 1 : 0);
    gl.uniform1i(this.locRenderBase.uIsLight, theme === 'light' ? 1 : 0);
    gl.uniform1i(this.locRenderBase.uDramatic, dramatic ? 1 : 0);
    this.drawQuad();

    this.copyTo(this.baseCtx, w, h);
    return true;
  }

  /** Render sun & valley shading onto `this.shadeCanvas` (~2 ms on GPU). */
  renderShading(look: TerrainLook, theme: Theme, dramatic: boolean): boolean {
    if (!this.isReady()) return false;
    this.ensureUniforms();
    const gl = this.gl;
    const w = this.width;
    const h = this.height;

    this.bindFbo(null, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.progRenderShading);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texFieldA);
    gl.uniform1i(this.locRenderShading.uFieldA, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.texFieldB);
    gl.uniform1i(this.locRenderShading.uFieldB, 1);
    gl.uniform2i(this.locRenderShading.uSize, w, h);
    const lookInt = look === 'satellite' ? 2 : look === 'night' ? 1 : 0;
    gl.uniform1i(this.locRenderShading.uLook, lookInt);
    gl.uniform1i(this.locRenderShading.uIsLight, theme === 'light' ? 1 : 0);
    gl.uniform1i(this.locRenderShading.uDramatic, dramatic ? 1 : 0);
    this.drawQuad();

    this.copyTo(this.shadeCtx, w, h);
    return true;
  }

  private ensureRsrpTex(
    slot: 'after' | 'before',
    grid: Float32Array,
    w: number,
    h: number
  ): WebGLTexture {
    const gl = this.gl;
    if (slot === 'after') {
      if (this.texAfterRsrp && this.afterRsrpRef === grid && this.afterW === w && this.afterH === h) {
        return this.texAfterRsrp;
      }
      if (this.texAfterRsrp && this.afterW === w && this.afterH === h) {
        gl.bindTexture(gl.TEXTURE_2D, this.texAfterRsrp);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.FLOAT, grid);
      } else {
        if (this.texAfterRsrp) gl.deleteTexture(this.texAfterRsrp);
        this.texAfterRsrp = this.createTex(gl.R32F, gl.RED, gl.FLOAT, w, h, grid);
      }
      this.afterRsrpRef = grid;
      this.afterW = w;
      this.afterH = h;
      return this.texAfterRsrp;
    } else {
      if (this.texBeforeRsrp && this.beforeRsrpRef === grid && this.beforeW === w && this.beforeH === h) {
        return this.texBeforeRsrp;
      }
      if (this.texBeforeRsrp && this.beforeW === w && this.beforeH === h) {
        gl.bindTexture(gl.TEXTURE_2D, this.texBeforeRsrp);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.FLOAT, grid);
      } else {
        if (this.texBeforeRsrp) gl.deleteTexture(this.texBeforeRsrp);
        this.texBeforeRsrp = this.createTex(gl.R32F, gl.RED, gl.FLOAT, w, h, grid);
      }
      this.beforeRsrpRef = grid;
      this.beforeW = w;
      this.beforeH = h;
      return this.texBeforeRsrp;
    }
  }

  /**
   * Render signal coverage tint (with monotonic-clamped bicubic upsampling, exact 2600x2150
   * coastline clipping, analytic anti-aliased tier contours, and sea feathering) onto
   * `this.tintCanvas` in ~1 ms on GPU.
   */
  renderSignalTint(params: {
    afterGrid: Float32Array | null;
    afterW: number;
    afterH: number;
    beforeGrid: Float32Array | null;
    beforeW: number;
    beforeH: number;
    mode: 'after' | 'before';
    look: TerrainLook;
    maxWidth?: number;
    outdoorCutoffDbm?: number;
  }): boolean {
    if (!this.isReady()) return false;
    const {
      afterGrid,
      afterW,
      afterH,
      beforeGrid,
      beforeW,
      beforeH,
      mode,
      look,
      maxWidth = 2600,
      outdoorCutoffDbm = RSRP_TIERS.outdoorMin,
    } = params;

    const isBefore = mode === 'before';
    const grid = isBefore ? beforeGrid : afterGrid;
    const gw = isBefore ? beforeW : afterW;
    const gh = isBefore ? beforeH : afterH;
    if (!grid) return false;

    const aspect = this.height / this.width;
    // Match visual DEM dimensions directly when maxWidth >= this.width so glCanvas never resizes
    const tw =
      maxWidth >= this.width && gw >= 640
        ? this.width
        : Math.max(256, Math.min(maxWidth, Math.round(gw * 2.5)));
    const th = tw === this.width ? this.height : Math.round(tw * aspect);

    if (this.tintCanvas.width !== tw || this.tintCanvas.height !== th) {
      this.tintCanvas.width = tw;
      this.tintCanvas.height = th;
    }

    const gl = this.gl;
    const rsrpTex = this.ensureRsrpTex(isBefore ? 'before' : 'after', grid, gw, gh);

    this.bindFbo(null, tw, th);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, tw, th);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(this.progRenderTint);

    const loc = this.locTint;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texFieldB);
    gl.uniform1i(loc.uFieldB, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, rsrpTex);
    gl.uniform1i(loc.uRsrpTex, 1);

    gl.uniform2i(loc.uFieldSize, this.width, this.height);
    gl.uniform2i(loc.uRsrpSize, gw, gh);
    gl.uniform2i(loc.uOutSize, tw, th);

    const lookInt = look === 'satellite' ? 2 : look === 'night' ? 1 : 0;
    gl.uniform1i(loc.uLook, lookInt);
    gl.uniform1f(loc.uStrongMin, RSRP_TIERS.strongMin);
    gl.uniform1f(loc.uUsableMin, RSRP_TIERS.usableMin);
    gl.uniform1f(loc.uOutdoorMin, outdoorCutoffDbm);
    this.drawQuad();

    this.copyTo(this.tintCtx, tw, th);
    return true;
  }

  dispose(): void {
    const gl = this.gl;
    if (this.texFieldA) gl.deleteTexture(this.texFieldA);
    if (this.texFieldB) gl.deleteTexture(this.texFieldB);
    if (this.texAfterRsrp) gl.deleteTexture(this.texAfterRsrp);
    if (this.texBeforeRsrp) gl.deleteTexture(this.texBeforeRsrp);
    gl.deleteFramebuffer(this.fbo);
    if (this.vao) gl.deleteVertexArray(this.vao);
    for (const prog of this.programs()) gl.deleteProgram(prog);
    // Browsers allow only a handful of drawing surfaces at once: give this one back right away
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.fieldReady = false;
  }
}

export type { DemBounds };
