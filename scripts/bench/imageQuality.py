"""
Quantitative Visual Quality Evaluation Metrics (SSIM, PSNR, MAE, Signal-Tier Color Distribution).
Used to verify zero visual quality degradation across optimizations.
"""
import json
import sys
import numpy as np
from PIL import Image


def compute_ssim_channel(a: np.ndarray, b: np.ndarray) -> float:
    """Global + block-averaged SSIM (8x8 blocks) for fast, accurate perceptual comparison."""
    h, w = a.shape
    bh, bw = h // 8, w // 8
    a_blk = a[: bh * 8, : bw * 8].reshape(bh, 8, bw, 8).transpose(0, 2, 1, 3).reshape(-1, 64)
    b_blk = b[: bh * 8, : bw * 8].reshape(bh, 8, bw, 8).transpose(0, 2, 1, 3).reshape(-1, 64)

    mu_a = a_blk.mean(axis=1)
    mu_b = b_blk.mean(axis=1)
    var_a = ((a_blk - mu_a[:, None]) ** 2).mean(axis=1)
    var_b = ((b_blk - mu_b[:, None]) ** 2).mean(axis=1)
    cov_ab = ((a_blk - mu_a[:, None]) * (b_blk - mu_b[:, None])).mean(axis=1)

    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2
    num = (2.0 * mu_a * mu_b + c1) * (2.0 * cov_ab + c2)
    den = (mu_a ** 2 + mu_b ** 2 + c1) * (var_a + var_b + c2)
    return float(np.mean(num / den))


def compare_images(path_a: str, path_b: str) -> dict:
    img_a = np.asarray(Image.open(path_a).convert("RGB"), dtype=np.float64)
    img_b = np.asarray(Image.open(path_b).convert("RGB"), dtype=np.float64)
    if img_a.shape != img_b.shape:
        raise ValueError(f"Shape mismatch: {img_a.shape} vs {img_b.shape}")

    diff = np.abs(img_a - img_b)
    mae = float(np.mean(diff))
    mse = float(np.mean(diff ** 2))
    psnr = float(10.0 * np.log10((255.0 ** 2) / mse)) if mse > 1e-12 else 99.0
    ssim = float(np.mean([compute_ssim_channel(img_a[:, :, c], img_b[:, :, c]) for c in range(3)]))

    # Pixel fraction differing by > 10/255 in any channel
    changed_pct = float(np.mean(np.max(diff, axis=2) > 10.0) * 100.0)

    # RGB 32-bin histogram correlation (catches color shift even if geometry matches)
    hist_corrs = []
    for c in range(3):
        ha, _ = np.histogram(img_a[:, :, c], bins=32, range=(0, 256))
        hb, _ = np.histogram(img_b[:, :, c], bins=32, range=(0, 256))
        if ha.std() > 0 and hb.std() > 0:
            hist_corrs.append(float(np.corrcoef(ha, hb)[0, 1]))
        else:
            hist_corrs.append(1.0)

    return {
        "ssim": round(ssim, 5),
        "psnrDb": round(psnr, 2),
        "mae": round(mae, 3),
        "changedPxPct": round(changed_pct, 3),
        "histCorr": round(float(np.mean(hist_corrs)), 5),
    }


def check_animation_motion(path_t0: str, path_t1: str) -> dict:
    """Measure subtle pixel motion between two frames to confirm 3D animations are alive."""
    a = np.asarray(Image.open(path_t0).convert("RGB"), dtype=np.float64)
    b = np.asarray(Image.open(path_t1).convert("RGB"), dtype=np.float64)
    diff = np.max(np.abs(a - b), axis=2)
    # Count pixels that changed moderately (3D rings/beacons) without whole-screen corruption
    moving_px = int(np.sum(diff > 4.0))
    total_px = int(diff.size)
    return {
        "movingPixels": moving_px,
        "movingPct": round((moving_px / total_px) * 100.0, 4),
        "maxDelta": round(float(np.max(diff)), 2),
    }


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "compare":
        print(json.dumps(compare_images(sys.argv[2], sys.argv[3])))
    elif mode == "motion":
        print(json.dumps(check_animation_motion(sys.argv[2], sys.argv[3])))
    else:
        raise SystemExit(f"Unknown mode: {mode}")
