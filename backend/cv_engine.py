"""Calibrated computer-vision pipeline for Lift Vision (`apps/lift-vision`).

Implements:
1. Keyframe-dense 540px H.264 proxy transcoding via ffmpeg + VFR-safe PTS probing via ffprobe.
2. Automatic 450 mm calibrated plate detection (Rogue red HSV + BGR purity + ellipse fit,
   with multi-scale Hough Circle fallback) and continuous-track active lift window localization.
3. Subpixel frame-to-frame forward-backward Lucas-Kanade optical flow fused with
   elliptical-interior masked Normalized Cross-Correlation (immune to bottom torso/floor
   occlusion and background clutter).
4. Zero-lag 4th-order Butterworth low-pass filtering (Savitzky-Golay fallback) before vertical
   differentiation, lift-type-aware phase segmentation, and biomechanics metric extraction.
"""
from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from scipy.signal import butter, filtfilt, savgol_filter

from .config import get_settings
from .models import (
    AttemptOutcome,
    CalibrationMeta,
    LiftAnalysis,
    LiftMetrics,
    LiftPhase,
    LiftType,
    TrajectoryFrame,
)

DEFAULT_PLATE_DIAMETER_MM = 450.0
PLATE_DIAMETER_M = DEFAULT_PLATE_DIAMETER_MM / 1000.0


def _resolve_plate_diameter_mm(plate_diameter_mm: Optional[float]) -> float:
    eff = float(plate_diameter_mm) if plate_diameter_mm is not None else get_settings().plate_diameter_mm
    if not (200.0 <= eff <= 600.0):
        raise ValueError(f"plate_diameter_mm must be between 200 and 600, got {eff}")
    return eff


@dataclass
class VideoMeta:
    width: int
    height: int
    fps: float
    duration: float
    nb_frames: int
    pts: list[float]


@dataclass
class PlateCandidate:
    score: float
    cx: float
    cy: float
    r_maj: float
    aspect: float
    solidity: float
    area: float
    mot_frac: float = 1.0
    angle_deg: float = 0.0


def transcode_to_proxy(src_path: Path, dst_path: Path, target_width: int = 540) -> VideoMeta:
    """Transcode source video into a seekable, keyframe-dense H.264 MP4 proxy."""
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-i",
        str(src_path),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        f"scale={target_width}:-2",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "22",
        "-g",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        str(dst_path),
    ]
    subprocess.run(cmd, check=True)
    return probe_video_meta(dst_path)


def probe_video_meta(video_path: Path) -> VideoMeta:
    """Probe resolution, exact FPS, frame count, and sorted packet PTS timestamps."""
    info_raw = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate,avg_frame_rate,duration,nb_frames",
            "-of",
            "json",
            str(video_path),
        ],
        text=True,
    )
    stream = json.loads(info_raw)["streams"][0]
    width = int(stream["width"])
    height = int(stream["height"])

    def _parse_rate(rate_str: str) -> float:
        if "/" in rate_str:
            num, den = rate_str.split("/", 1)
            return float(num) / max(1.0, float(den))
        return float(rate_str)

    fps = _parse_rate(stream.get("avg_frame_rate") or stream.get("r_frame_rate") or "30/1")

    pts_raw = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "packet=pts_time",
            "-of",
            "csv=p=0",
            str(video_path),
        ],
        text=True,
    )
    pts = sorted(float(line.strip()) for line in pts_raw.splitlines() if line.strip())
    if not pts:
        cap = cv2.VideoCapture(str(video_path))
        nb = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        cap.release()
        pts = [i / fps for i in range(max(1, nb))]

    nb_frames = len(pts)
    duration = float(stream.get("duration") or (pts[-1] + 1.0 / fps))
    return VideoMeta(
        width=width,
        height=height,
        fps=fps,
        duration=duration,
        nb_frames=nb_frames,
        pts=pts,
    )


def _compute_background_median(video_path: Path, nb_frames: int, n_samples: int = 18) -> np.ndarray:
    """Build a static background reference from uniformly sampled frames across the clip."""
    cap = cv2.VideoCapture(str(video_path))
    n = max(1, nb_frames)
    idxs = np.linspace(0, n - 1, min(n_samples, n), dtype=int)
    frames: list[np.ndarray] = []
    for idx in idxs:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
        ok, frame = cap.read()
        if ok:
            frames.append(frame)
    cap.release()
    if not frames:
        raise RuntimeError(f"Failed to sample frames for background median from {video_path}")
    return np.median(np.stack(frames, axis=0), axis=0).astype(np.uint8)


def _compute_motion_mask(bgr: np.ndarray, bg_median: np.ndarray, thresh: int = 20) -> np.ndarray:
    """Foreground motion mask eliminating stationary rack/weight-tree plates."""
    diff = np.max(np.abs(bgr.astype(np.int16) - bg_median.astype(np.int16)), axis=2)
    mask = (diff > thresh).astype(np.uint8) * 255
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k_close, iterations=2)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, k_open, iterations=1)
    return mask


def _ellipse_motion_fraction(
    motion_mask: Optional[np.ndarray], cx: float, cy: float, rx: float, ry: float
) -> float:
    """Compute fraction of pixels inside a clipped ellipse that belong to the moving foreground."""
    if motion_mask is None:
        return 1.0
    h, w = motion_mask.shape[:2]
    rx_s = max(4.0, rx)
    ry_s = max(4.0, ry)
    x0 = max(0, int(np.floor(cx - rx_s)))
    x1 = min(w, int(np.ceil(cx + rx_s)) + 1)
    y0 = max(0, int(np.floor(cy - ry_s)))
    y1 = min(h, int(np.ceil(cy + ry_s)) + 1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    sy, sx = np.ogrid[y0:y1, x0:x1]
    ell = (((sx - cx) / rx_s) ** 2 + ((sy - cy) / ry_s) ** 2) <= 1.0
    area = int(np.sum(ell))
    if area < 16:
        return 0.0
    sub = motion_mask[y0:y1, x0:x1] > 0
    return float(np.sum(sub & ell)) / float(area)


def _ring_edge_stats(
    gx: np.ndarray,
    gy: np.ndarray,
    motion_mask: Optional[np.ndarray],
    cx: float,
    cy: float,
    r_maj: float,
    aspect: float = 1.0,
    angle_deg: float = 0.0,
    mag_thresh: float = 18.0,
) -> tuple[float, float, float, float]:
    """Evaluate radial gradient coherence and inner-ring motion around a candidate circle/ellipse."""
    h, w = gx.shape[:2]
    thetas = np.linspace(0.0, 2.0 * np.pi, 180, endpoint=False)
    cos_t = np.cos(thetas)
    sin_t = np.sin(thetas)
    rx = max(4.0, r_maj * max(0.45, min(1.0, aspect)))
    ry = max(4.0, r_maj)

    phi = np.deg2rad(angle_deg)
    c_p, s_p = float(np.cos(phi)), float(np.sin(phi))
    lx = rx * cos_t
    ly = ry * sin_t
    px = cx + lx * c_p - ly * s_p
    py = cy + lx * s_p + ly * c_p

    # Outward normal approximation along ellipse perimeter
    nx = (cos_t / rx) * c_p - (sin_t / ry) * s_p
    ny = (cos_t / rx) * s_p + (sin_t / ry) * c_p
    n_norm = np.hypot(nx, ny) + 1e-6
    nx /= n_norm
    ny /= n_norm

    xs = np.round(px).astype(int)
    ys = np.round(py).astype(int)
    valid = (xs >= 1) & (xs < w - 1) & (ys >= 1) & (ys < h - 1)
    n_vis = int(np.sum(valid))
    if n_vis < 60:
        return 0.0, 0.0, 0.0, 0.0

    vx, vy = xs[valid], ys[valid]
    g_rad = gx[vy, vx] * nx[valid] + gy[vy, vx] * ny[valid]
    mag = np.abs(g_rad)
    frac = float(np.mean(mag > mag_thresh))
    mag_cap = np.minimum(mag, 65.0)
    p30 = float(np.percentile(mag_cap, 30))
    p50 = float(np.percentile(mag_cap, 50))

    if motion_mask is None:
        ring_mot = 1.0
    else:
        shrink = max(0.5, (r_maj - 5.0) / max(1.0, r_maj))
        ix = np.clip(np.round(cx + (px[valid] - cx) * shrink).astype(int), 0, w - 1)
        iy = np.clip(np.round(cy + (py[valid] - cy) * shrink).astype(int), 0, h - 1)
        ring_mot = float(np.mean(motion_mask[iy, ix] > 0))

    return frac, p30, p50, ring_mot


def _rogue_red_mask(bgr: np.ndarray) -> np.ndarray:
    """Segment vivid red 25 kg Rogue calibrated plates while rejecting warm skin tones."""
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    m1 = cv2.inRange(hsv, np.array([0, 92, 25]), np.array([6, 255, 255]))
    m2 = cv2.inRange(hsv, np.array([165, 92, 25]), np.array([179, 255, 255]))
    mask = cv2.bitwise_or(m1, m2)

    b, g, r = cv2.split(bgr.astype(np.int16))
    red_pure = ((r - np.maximum(g, b)) >= 12) & (r >= 38)
    mask = cv2.bitwise_and(mask, (red_pure.astype(np.uint8) * 255))

    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=2)
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, kernel, iterations=1)
    return mask


def detect_red_plate_candidates(
    bgr: np.ndarray, motion_mask: Optional[np.ndarray] = None
) -> list[PlateCandidate]:
    """Find red calibrated plate contours and fit ellipses to recover 450 mm vertical radius."""
    h, w = bgr.shape[:2]
    mask = _rogue_red_mask(bgr)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    candidates: list[PlateCandidate] = []
    min_h = max(36, int(0.045 * h))
    max_h = int(0.45 * h)

    for cnt in contours:
        area = float(cv2.contourArea(cnt))
        if area < 900.0:
            continue
        x, y, bw, bh = cv2.boundingRect(cnt)
        if bh < min_h or bh > max_h or bw < 20:
            continue
        aspect = bw / float(bh)
        if aspect < 0.35 or aspect > 1.30:
            continue
        hull_area = float(cv2.contourArea(cv2.convexHull(cnt)))
        solidity = area / max(1.0, hull_area)
        if solidity < 0.58:
            continue
        if len(cnt) >= 5:
            (ex, ey), (ma, MA), ang = cv2.fitEllipse(cnt)
            r_maj = 0.5 * max(ma, MA)
            ell_aspect = min(ma, MA) / max(1e-6, max(ma, MA))
            angle_deg = float(ang) if MA >= ma else float(ang + 90.0)
        else:
            ex, ey = x + 0.5 * bw, y + 0.5 * bh
            r_maj = 0.5 * bh
            ell_aspect = min(aspect, 1.0)
            angle_deg = 0.0

        mot_frac = _ellipse_motion_fraction(
            motion_mask, float(ex), float(ey), float(r_maj * ell_aspect), float(r_maj)
        )
        # Penalize plates partially clipped by the frame boundary so full face-on plates win
        border_pen = 0.25 if (x <= 3 or x + bw >= w - 3 or y <= 3 or y + bh >= h - 3) else 1.0
        score = area * (solidity ** 2) * border_pen
        candidates.append(
            PlateCandidate(
                score=score,
                cx=float(ex),
                cy=float(ey),
                r_maj=float(r_maj),
                aspect=float(ell_aspect),
                solidity=float(solidity),
                area=area,
                mot_frac=mot_frac,
                angle_deg=angle_deg,
            )
        )

    candidates.sort(key=lambda c: c.score, reverse=True)
    return candidates[:6]


def _detect_universal_candidates(
    bgr: np.ndarray,
    motion_mask: np.ndarray,
    clahe: Optional[cv2.CLAHE] = None,
) -> list[PlateCandidate]:
    """Color-agnostic motion-gated plate detector (Hough circles + foreground contour ellipses).

    Suppresses stationary background rack/tree plates via feathered foreground masking,
    detecting black, steel, iron, bumper, yellow, green, blue, and red plates cleanly.
    """
    h, w = bgr.shape[:2]
    min_dim = min(h, w)
    min_r = max(16, int(round(0.06 * min_dim)))
    max_r = max(min_r + 8, int(round(0.30 * min_dim)))

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    if clahe is None:
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    cgray = clahe.apply(gray).astype(np.float32)

    mot_dil = cv2.dilate(motion_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    mot_soft = cv2.GaussianBlur(mot_dil.astype(np.float32) / 255.0, (21, 21), 5.0)
    gray_fg = np.clip(cgray * mot_soft + 128.0 * (1.0 - mot_soft), 0, 255).astype(np.uint8)
    blur_fg = cv2.GaussianBlur(gray_fg, (7, 7), 1.5)

    gray_f = gray.astype(np.float32)
    gx = cv2.Sobel(gray_f, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray_f, cv2.CV_32F, 0, 1, ksize=3)

    raw_cands: list[PlateCandidate] = []

    circles = cv2.HoughCircles(
        blur_fg,
        cv2.HOUGH_GRADIENT,
        dp=1.2,
        minDist=max(24, min_dim // 8),
        param1=100,
        param2=32,
        minRadius=min_r,
        maxRadius=max_r,
    )
    if circles is not None:
        for cx_f, cy_f, rad_f in circles[0][:10]:
            cx, cy, rad = float(cx_f), float(cy_f), float(rad_f)
            mot_frac = _ellipse_motion_fraction(motion_mask, cx, cy, rad, rad)
            if mot_frac < 0.32:
                continue
            clipped = (cx - rad <= 4) or (cx + rad >= w - 4) or (cy - rad <= 4) or (cy + rad >= h - 4)
            frac, p30, _, _ = _ring_edge_stats(gx, gy, motion_mask, cx, cy, rad, aspect=1.0)
            min_frac = 0.42 if clipped else 0.50
            min_p30 = 6.0 if clipped else 8.0
            if frac < min_frac or p30 < min_p30:
                continue
            border_pen = 0.65 if clipped else 1.0
            area = float(np.pi * rad * rad)
            score = rad * (mot_frac ** 1.5) * (frac ** 2) * (1.0 + 0.05 * min(p30, 50.0)) * border_pen * 100.0
            raw_cands.append(
                PlateCandidate(
                    score=score,
                    cx=cx,
                    cy=cy,
                    r_maj=rad,
                    aspect=0.96,
                    solidity=0.92,
                    area=area,
                    mot_frac=mot_frac,
                    angle_deg=0.0,
                )
            )

    # Foreground Canny contour ellipse fitting (captures oblique non-red plates & dark bumpers)
    edges = cv2.Canny(blur_fg, 45, 130)
    edges = cv2.bitwise_and(edges, mot_dil)
    edges = cv2.dilate(edges, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
    contours, _ = cv2.findContours(edges, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    for cnt in contours:
        if len(cnt) < 16:
            continue
        x, y, bw, bh = cv2.boundingRect(cnt)
        if bh < 2 * min_r or bh > int(2.2 * max_r) or bw < min_r:
            continue
        (ex, ey), (ma, MA), ang = cv2.fitEllipse(cnt)
        if ma <= 1.0 or MA <= 1.0:
            continue
        r_maj = 0.5 * max(ma, MA)
        ell_aspect = min(ma, MA) / max(ma, MA)
        if not (min_r <= r_maj <= int(0.28 * min_dim) and 0.55 <= ell_aspect <= 1.0):
            continue
        angle_deg = float(ang) if MA >= ma else float(ang + 90.0)
        mot_frac = _ellipse_motion_fraction(
            motion_mask, float(ex), float(ey), float(r_maj * ell_aspect), float(r_maj)
        )
        if mot_frac < 0.38:
            continue
        frac, p30, _, _ = _ring_edge_stats(
            gx, gy, motion_mask, float(ex), float(ey), float(r_maj), aspect=float(ell_aspect), angle_deg=angle_deg
        )
        if frac < 0.58 or p30 < 12.0:
            continue
        clipped = (ex - r_maj <= 4) or (ex + r_maj >= w - 4) or (ey - r_maj <= 4) or (ey + r_maj >= h - 4)
        border_pen = 0.65 if clipped else 1.0
        area = float(np.pi * r_maj * r_maj * ell_aspect)
        score = r_maj * (mot_frac ** 1.5) * (frac ** 2) * (1.0 + 0.05 * min(p30, 50.0)) * border_pen * 100.0
        raw_cands.append(
            PlateCandidate(
                score=score,
                cx=float(ex),
                cy=float(ey),
                r_maj=float(r_maj),
                aspect=float(ell_aspect),
                solidity=0.88,
                area=area,
                mot_frac=mot_frac,
                angle_deg=angle_deg,
            )
        )

    # Deduplicate concentric and overlapping detections on the same hub center (keep highest score)
    raw_cands.sort(key=lambda c: c.score, reverse=True)
    kept: list[PlateCandidate] = []
    for c in raw_cands:
        dup = False
        for k in kept:
            if np.hypot(c.cx - k.cx, c.cy - k.cy) < 0.40 * max(c.r_maj, k.r_maj):
                dup = True
                break
        if not dup:
            kept.append(c)
        if len(kept) >= 4:
            break
    if len(kept) > 1:
        top_sc = kept[0].score
        kept = [c for c in kept if c.score >= 0.50 * top_sc]
    return kept


def _refine_outer_450mm_rim(
    bgr: np.ndarray,
    motion_mask: np.ndarray,
    cx: float,
    cy: float,
    r_init: float,
    aspect: float = 1.0,
) -> tuple[float, float, float, float]:
    """Expand concentrically from a detected inner plate rim to the true 450 mm outer rim."""
    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)

    r_min = max(16, int(round(0.95 * r_init)))
    border_clear = int(min(cx, w - 1 - cx, cy, h - 1 - cy) - 2)
    r_max = int(min(2.60 * r_init, 0.34 * min(w, h), border_clear))
    if r_max <= r_min + 2:
        return cx, cy, r_init, 0.0

    shift = max(2, int(round(0.03 * r_init)))
    offsets = [(0, 0), (-shift, 0), (shift, 0), (0, -shift), (0, shift)]
    outer_candidates: list[int] = []
    for dx, dy in offsets:
        tcx, tcy = cx + dx, cy + dy
        b_clr = int(min(tcx, w - 1 - tcx, tcy, h - 1 - tcy) - 2)
        for rad in range(r_min, min(r_max, b_clr) + 1):
            frac, p30, p50, ring_mot = _ring_edge_stats(
                gx, gy, motion_mask, tcx, tcy, float(rad), aspect=aspect
            )
            if frac >= 0.56 and p30 >= 12.0 and p50 >= 25.0 and ring_mot >= 0.50:
                outer_candidates.append(rad)

    if not outer_candidates:
        return cx, cy, r_init, 0.0

    max_cand_r = max(outer_candidates)
    best_sc = -1.0
    best_r = float(max_cand_r)
    best_cx, best_cy = cx, cy
    step = max(1, shift // 2)
    for dx in range(-shift * 2, shift * 2 + 1, step):
        for dy in range(-shift * 2, shift * 2 + 1, step):
            tcx, tcy = cx + dx, cy + dy
            b_clr = int(min(tcx, w - 1 - tcx, tcy, h - 1 - tcy) - 2)
            lo_r = max(r_min, max_cand_r - 5)
            hi_r = min(r_max, b_clr, max_cand_r + 4)
            for rad in range(lo_r, hi_r + 1):
                frac, p30, p50, ring_mot = _ring_edge_stats(
                    gx, gy, motion_mask, tcx, tcy, float(rad), aspect=aspect
                )
                if frac >= 0.56 and p30 >= 12.0 and ring_mot >= 0.50:
                    sc = frac * (p30 + 0.5 * p50) * (0.8 + 0.2 * ring_mot) * ((rad / max(1.0, max_cand_r)) ** 0.30)
                    if sc > best_sc:
                        best_sc = sc
                        best_r = float(rad)
                        best_cx, best_cy = float(tcx), float(tcy)

    # Verify disc continuity across [r_init, best_r] so we never expand into empty background
    if best_r > 1.06 * r_init:
        disc_mot = _ellipse_motion_fraction(motion_mask, best_cx, best_cy, best_r * aspect, best_r)
        if disc_mot < 0.45:
            return cx, cy, r_init, 0.0

    return best_cx, best_cy, best_r, best_sc


def _link_tracks(
    sampled: list[tuple[int, float, list[PlateCandidate]]],
) -> list[list[tuple[int, float, PlateCandidate]]]:
    """Link coarse detections across sampled frames into continuous tracks."""
    tracks: list[list[tuple[int, float, PlateCandidate]]] = []
    for fidx, t, cands in sampled:
        if not cands:
            continue
        used_cands: set[int] = set()
        candidates_to_tracks: list[tuple[float, int, int]] = []
        for tidx, trk in enumerate(tracks):
            _, prev_t, prev_c = trk[-1]
            dt = t - prev_t
            if dt <= 0 or dt > 1.35:
                continue
            max_dist = max(48.0, 0.95 * prev_c.r_maj) * max(1.0, min(2.0, (dt / 0.15) ** 0.55))
            for cidx, c in enumerate(cands):
                dist = float(np.hypot(c.cx - prev_c.cx, c.cy - prev_c.cy))
                r_ratio = c.r_maj / max(1.0, prev_c.r_maj)
                if dist <= max_dist and 0.66 <= r_ratio <= 1.48:
                    candidates_to_tracks.append((dist, tidx, cidx))

        candidates_to_tracks.sort(key=lambda item: item[0])
        matched_tracks: set[int] = set()
        for _, tidx, cidx in candidates_to_tracks:
            if tidx in matched_tracks or cidx in used_cands:
                continue
            tracks[tidx].append((fidx, t, cands[cidx]))
            matched_tracks.add(tidx)
            used_cands.add(cidx)

        for cidx, c in enumerate(cands):
            if cidx not in used_cands:
                tracks.append([(fidx, t, c)])

    return _stitch_colocated_tracks(tracks)


def _stitch_colocated_tracks(
    tracks: list[list[tuple[int, float, PlateCandidate]]],
) -> list[list[tuple[int, float, PlateCandidate]]]:
    """Merge sequential non-overlapping tracks of the same plate across brief flickers or top pauses."""
    if len(tracks) <= 1:
        return tracks

    stitched: list[list[tuple[int, float, PlateCandidate]]] = [
        list(trk) for trk in sorted((t for t in tracks if t), key=lambda tr: tr[0][1])
    ]
    merged = True
    while merged:
        merged = False
        for i in range(len(stitched)):
            trk_a = stitched[i]
            if len(trk_a) < 4:
                continue
            end_t = trk_a[-1][1]
            end_x = trk_a[-1][2].cx
            med_r_a = float(np.median([p[2].r_maj for p in trk_a]))
            med_x_a = float(np.median([p[2].cx for p in trk_a]))

            best_j = -1
            best_cost = float("inf")
            for j in range(i + 1, len(stitched)):
                trk_b = stitched[j]
                if len(trk_b) < 4:
                    continue
                start_t = trk_b[0][1]
                dt = start_t - end_t
                if dt <= 0.0:
                    continue
                if dt > 3.5:
                    break
                med_r_b = float(np.median([p[2].r_maj for p in trk_b]))
                r_ratio = med_r_b / max(1.0, med_r_a)
                if not (0.80 <= r_ratio <= 1.25):
                    continue
                med_x_b = float(np.median([p[2].cx for p in trk_b]))
                max_r = max(med_r_a, med_r_b)
                lane_dx = abs(med_x_b - med_x_a)
                seam_dx = abs(trk_b[0][2].cx - end_x)
                if lane_dx <= 1.15 * max_r and seam_dx <= 1.45 * max_r:
                    cost = dt * 30.0 + lane_dx + 0.5 * seam_dx
                    if cost < best_cost:
                        best_cost = cost
                        best_j = j

            if best_j >= 0:
                stitched[i].extend(stitched[best_j])
                stitched.pop(best_j)
                merged = True
                break

    return stitched


def _robust_median_smooth(arr: np.ndarray, k: int = 5) -> np.ndarray:
    if len(arr) < k:
        return arr.copy()
    pad = k // 2
    padded = np.pad(arr, (pad, pad), mode="edge")
    return np.array([np.median(padded[i : i + k]) for i in range(len(arr))], dtype=float)


def _find_rep_peaks_in_track(
    ts: np.ndarray,
    xs: np.ndarray,
    ys: np.ndarray,
    med_r: float,
    lift_type: LiftType,
) -> list[tuple[int, float, int]]:
    """Locate all valid rep turnaround indices in a 10 Hz candidate track.

    Returns list of `(peak_k, exc_px, start_k)` where `peak_k` is the rep bottom
    (squat/bench) or top lockout (deadlift), `exc_px` is vertical excursion in px,
    and `start_k` is the preceding top/floor reference index.
    """
    n = len(ts)
    if n < 8:
        return []
    reps: list[tuple[int, float, int]] = []

    if lift_type in ("squat", "bench"):
        min_exc = max(16.0, 0.35 * med_r)
        raw_reps: list[tuple[int, float, int, float]] = []
        for k in range(3, n - 2):
            # Local maximum of y (turnaround bottom) over +-1.0s window
            loc_mask = (ts >= ts[k] - 1.0) & (ts <= ts[k] + 1.0)
            if ys[k] < float(np.max(ys[loc_mask])) - 1e-4:
                continue
            pre_mask = (ts >= ts[k] - 4.2) & (ts <= ts[k] - 0.25)
            post_mask = (ts > ts[k]) & (ts <= ts[k] + 4.8)
            if np.sum(pre_mask) < 2 or np.sum(post_mask) < 2:
                continue
            pre_idxs = np.where(pre_mask)[0]
            top_rel = int(np.argmin(ys[pre_idxs]))
            top_k = int(pre_idxs[top_rel])
            # For single-rep clips with long steady hold, refine pre_y via 20th percentile
            if float(np.std(ys[pre_mask])) < 0.22 * med_r:
                y_pre = float(np.percentile(ys[pre_mask], 20))
            else:
                y_pre = float(ys[top_k])
            exc = float(ys[k] - y_pre)
            if exc < min_exc or exc > 4.2 * med_r:
                continue
            if abs(float(xs[k] - xs[top_k])) > 0.85 * med_r:
                continue
            rebound = float(ys[k] - np.min(ys[post_mask]))
            if rebound < 0.25 * exc:
                continue
            raw_reps.append((k, exc, top_k, y_pre))

        for k, exc, top_k, y_pre in raw_reps:
            if not reps:
                reps.append((k, exc, top_k))
                continue
            prev_k, prev_exc, _ = reps[-1]
            # Two peaks are distinct reps ONLY if bar returned near top (>= 65% of drop) in between
            between_min_y = float(np.min(ys[prev_k : k + 1]))
            rise_between = float(ys[prev_k]) - between_min_y
            if ts[k] - ts[prev_k] < 1.3 or rise_between < 0.65 * max(exc, prev_exc):
                if exc > prev_exc:
                    reps[-1] = (k, exc, top_k)
            else:
                reps.append((k, exc, top_k))
    else:
        min_exc = max(18.0, 0.40 * med_r)
        raw_reps_dl: list[tuple[int, float, int]] = []
        for k in range(3, n - 1):
            loc_mask = (ts >= ts[k] - 1.2) & (ts <= ts[k] + 1.2)
            if ys[k] > float(np.min(ys[loc_mask])) + 1e-4:
                continue
            pre_mask = (ts >= ts[k] - 5.5) & (ts <= ts[k] - 0.35)
            if np.sum(pre_mask) < 2:
                continue
            pre_idxs = np.where(pre_mask)[0]
            fl_rel = int(np.argmax(ys[pre_idxs]))
            fl_k = int(pre_idxs[fl_rel])
            if float(np.std(ys[pre_mask])) < 0.22 * med_r:
                y_floor = float(np.percentile(ys[pre_mask], 80))
            else:
                y_floor = float(ys[fl_k])
            exc = float(y_floor - ys[k])
            if exc < min_exc or exc > 4.0 * med_r:
                continue
            if abs(float(xs[k] - xs[fl_k])) > 0.85 * med_r:
                continue
            raw_reps_dl.append((k, exc, fl_k))

        for k, exc, fl_k in raw_reps_dl:
            if not reps:
                reps.append((k, exc, fl_k))
                continue
            prev_k, prev_exc, _ = reps[-1]
            # Two deadlift lockouts are distinct reps ONLY if bar returned near floor in between
            between_max_y = float(np.max(ys[prev_k : k + 1]))
            drop_between = between_max_y - float(ys[prev_k])
            if ts[k] - ts[prev_k] < 1.3 or drop_between < 0.65 * max(exc, prev_exc):
                if exc > prev_exc:
                    reps[-1] = (k, exc, fl_k)
            else:
                reps.append((k, exc, fl_k))

    if len(reps) > 1:
        best_r = max(reps, key=lambda r: r[1])
        max_exc = best_r[1]
        best_x = float(xs[best_r[0]])
        reps = [
            r for r in reps
            if r[1] >= 0.55 * max_exc and abs(float(xs[r[0]]) - best_x) <= 0.42 * med_r
        ]

    return reps


def _score_tracks(
    tracks: list[list[tuple[int, float, PlateCandidate]]],
    lift_type: LiftType,
) -> tuple[Optional[tuple], float]:
    """Evaluate linked tracks and return `(best_info, best_score)`."""
    valid_tracks = [trk for trk in tracks if len(trk) >= 12]
    if not valid_tracks:
        valid_tracks = sorted(tracks, key=len, reverse=True)[:1]

    best_info = None
    best_score = -1.0

    for trk in valid_tracks:
        if not trk:
            continue
        ts = np.array([p[1] for p in trk], dtype=float)
        xs = _robust_median_smooth(np.array([p[2].cx for p in trk], dtype=float), 5)
        ys = _robust_median_smooth(np.array([p[2].cy for p in trk], dtype=float), 5)
        rs = _robust_median_smooth(np.array([p[2].r_maj for p in trk], dtype=float), 5)
        mots = np.array([p[2].mot_frac for p in trk], dtype=float)
        med_r = float(np.median(rs))
        p85_mot = float(np.percentile(mots, 85))
        if p85_mot < 0.25:
            continue

        mean_area_score = float(np.median([p[2].score for p in trk]))
        reps = _find_rep_peaks_in_track(ts, xs, ys, med_r, lift_type)
        if not reps:
            continue
        best_rep = max(reps, key=lambda r: r[1])
        best_exc = best_rep[1]
        rep_bonus = 1.0 + 0.12 * min(len(reps) - 1, 6)
        trk_score = (
            (best_exc / max(1.0, med_r))
            * np.sqrt(max(1.0, mean_area_score))
            * (1.0 + 0.02 * min(len(trk), 120))
            * rep_bonus
            * (0.4 + 0.6 * p85_mot)
        )
        if trk_score > best_score:
            best_score = trk_score
            best_info = (trk, ts, xs, ys, rs, reps, best_rep[0], best_exc)

    return best_info, best_score


def _auto_detect_seed_and_window(
    proxy_path: Path, meta: VideoMeta, lift_type: LiftType
) -> tuple[int, float, float, float, float, float, float, str, float]:
    """Scan proxy sequentially at ~10 Hz to find calibrated 450mm plate and lift window.

    Returns:
        (seed_frame, cx, cy, plate_radius_px, aspect_ratio, win_start_sec, win_end_sec, method, min_track_cy)
    """
    bg_median = _compute_background_median(proxy_path, meta.nb_frames, n_samples=18)
    step = max(1, int(round(meta.fps / 10.0)))
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))

    cap = cv2.VideoCapture(str(proxy_path))
    red_sampled: list[tuple[int, float, list[PlateCandidate]]] = []
    sampled_frames: list[tuple[int, float, np.ndarray, np.ndarray]] = []

    fidx = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if fidx % step == 0:
            t = meta.pts[fidx] if fidx < len(meta.pts) else fidx / meta.fps
            mot = _compute_motion_mask(frame, bg_median)
            cands = detect_red_plate_candidates(frame, motion_mask=mot)
            red_sampled.append((fidx, t, cands))
            sampled_frames.append((fidx, t, frame, mot))
        fidx += 1
    cap.release()

    method = "auto_hough"
    use_red = False
    best_info = None

    n_with_red = sum(1 for _, _, cs in red_sampled if cs)
    if n_with_red >= max(6, int(0.15 * len(red_sampled))):
        red_tracks = _link_tracks(red_sampled)
        red_info, _ = _score_tracks(red_tracks, lift_type)
        if red_info is not None:
            r_trk, _, _, _, r_rs, r_reps, _, _ = red_info
            med_sol = float(np.median([p[2].solidity for p in r_trk]))
            med_r_red = float(np.median(r_rs))
            min_dim = min(meta.width, meta.height)
            # Probe active frames with the color-agnostic detector ONLY to verify red isn't a
            # concentric inner ring inside a larger plate OR a tiny far-side sliver.
            peak_indices = [r[0] for r in r_reps]
            probe_pts = [r_trk[min(len(r_trk) - 1, max(0, pk))] for pk in peak_indices]
            step_p = max(1, len(r_trk) // 6)
            probe_pts.extend(r_trk[max(0, peak_indices[0] - 15) : min(len(r_trk), peak_indices[-1] + 15) : step_p][:6])
            probe_map = {p[0]: p[2] for p in probe_pts}
            concentric_larger_hits = 0
            for sfidx, _, sfr, smot in sampled_frames:
                if sfidx not in probe_map:
                    continue
                rc = probe_map[sfidx]
                ucands = _detect_universal_candidates(sfr, smot, clahe=clahe)
                for uc in ucands:
                    is_concentric = (
                        np.hypot(uc.cx - rc.cx, uc.cy - rc.cy) < 0.24 * uc.r_maj
                        and uc.r_maj < 1.85 * med_r_red
                        and uc.aspect >= 0.85
                    )
                    is_tiny_sliver_vs_plate = med_r_red < 0.08 * min_dim and uc.r_maj > 1.35 * med_r_red
                    if uc.r_maj > 1.25 * med_r_red and uc.mot_frac >= 0.45 and (is_concentric or is_tiny_sliver_vs_plate):
                        concentric_larger_hits += 1
                        break
            if med_sol >= 0.70 and concentric_larger_hits < 2:
                use_red = True
                best_info = red_info

    if not use_red:
        univ_sampled: list[tuple[int, float, list[PlateCandidate]]] = []
        for sfidx, st, sfr, smot in sampled_frames:
            univ_sampled.append((sfidx, st, _detect_universal_candidates(sfr, smot, clahe=clahe)))
        univ_tracks = _link_tracks(univ_sampled)
        best_info, _ = _score_tracks(univ_tracks, lift_type)
        if best_info is None and univ_tracks:
            # Fallback to track with largest moving vertical span
            moving_trks = [
                tr for tr in univ_tracks
                if float(np.percentile([p[2].mot_frac for p in tr], 85)) >= 0.30
            ] or univ_tracks
            best_trk = max(
                moving_trks,
                key=lambda tr: (max(p[2].cy for p in tr) - min(p[2].cy for p in tr)) * np.sqrt(len(tr)),
            )
            ts = np.array([p[1] for p in best_trk], dtype=np.float64)
            xs = _robust_median_smooth(np.array([p[2].cx for p in best_trk], dtype=np.float64), 5)
            ys = _robust_median_smooth(np.array([p[2].cy for p in best_trk], dtype=np.float64), 5)
            rs = _robust_median_smooth(np.array([p[2].r_maj for p in best_trk], dtype=np.float64), 5)
            peak_idx = int(np.argmax(ys)) if lift_type in ("squat", "bench") else int(np.argmin(ys))
            exc = float(np.max(ys) - np.min(ys))
            best_info = (best_trk, ts, xs, ys, rs, [(peak_idx, exc, 0)], peak_idx, exc)

    if best_info is None:
        seed_frame = min(meta.nb_frames - 1, max(0, meta.nb_frames // 4))
        cy_def = float(meta.height) * 0.45
        return (
            seed_frame,
            float(meta.width) * 0.5,
            cy_def,
            max(18.0, float(meta.width) * 0.095),
            0.85,
            0.0,
            float(meta.duration),
            method,
            cy_def,
        )

    trk, ts, xs, ys, rs, reps, peak_k, best_exc = best_info
    med_r = float(np.median(rs))
    min_track_cy = float(np.min(ys))
    h, w = meta.height, meta.width

    if best_exc < 0.25 * med_r:
        win_start = max(0.0, float(ts[0]))
        win_end = min(meta.duration, float(ts[-1]))
        best_pt = max(trk, key=lambda p: p[2].score * p[2].solidity)
        return (
            best_pt[0],
            best_pt[2].cx,
            best_pt[2].cy,
            med_r,
            float(np.median([p[2].aspect for p in trk])),
            win_start,
            win_end,
            method,
            min_track_cy,
        )

    is_multirep = len(reps) >= 2
    first_rep_k, _, _ = reps[0]
    last_rep_k, _, _ = reps[-1]

    if lift_type in ("squat", "bench"):
        # Start of window from first rep descent
        bot1_t = float(ts[first_rep_k])
        bot1_y = float(ys[first_rep_k])
        pre1_mask = (ts >= bot1_t - 4.5) & (ts <= bot1_t - 0.30)
        y_pre1 = float(np.percentile(ys[pre1_mask], 20)) if np.any(pre1_mask) else float(ys[0])
        desc_k = first_rep_k
        thresh_top1 = y_pre1 + 0.08 * max(10.0, bot1_y - y_pre1)
        while desc_k > 0 and ys[desc_k] > thresh_top1:
            desc_k -= 1
        desc_t = float(ts[desc_k])
        desc_x = float(xs[desc_k])

        settled_k = desc_k
        while settled_k > 0 and abs(xs[settled_k] - desc_x) < 0.35 * med_r and (desc_t - ts[settled_k]) < 1.2:
            settled_k -= 1

        # End of window after last rep completion before walk-in/rack shift
        botn_t = float(ts[last_rep_k])
        botn_y = float(ys[last_rep_k])
        pren_mask = (ts >= botn_t - 4.0) & (ts <= botn_t - 0.25)
        y_pren = float(np.min(ys[pren_mask])) if np.any(pren_mask) else y_pre1
        thresh_topn = y_pren + 0.08 * max(10.0, botn_y - y_pren)
        end_k = last_rep_k
        ref_x = float(xs[last_rep_k])
        while end_k < len(ts) - 1:
            if abs(xs[end_k] - ref_x) > 0.65 * med_r and ts[end_k] > botn_t + 0.8:
                break
            if ys[end_k] <= thresh_topn and ts[end_k] > botn_t + 0.4:
                break
            if ts[end_k] - botn_t > 6.5:
                break
            end_k += 1

        win_start = max(0.0, float(ts[settled_k]) - 0.35)
        win_end = min(meta.duration, float(ts[end_k]) + 0.50)

        if use_red and not is_multirep:
            seed_cands = [
                p for p in trk
                if (win_start <= p[1] <= desc_t + 0.1) and abs(p[2].cx - desc_x) <= 0.35 * med_r
            ]
            if not seed_cands:
                seed_cands = trk[settled_k : min(len(trk), peak_k + 1)]
            plane_cands = [
                p for p in trk
                if (win_start <= p[1] <= desc_t + 0.35) and p[2].solidity >= 0.72 and abs(p[2].cx - desc_x) <= 0.55 * med_r
            ]
            if not plane_cands:
                plane_cands = seed_cands
            seed_pt = max(seed_cands, key=lambda p: p[2].score * p[2].solidity)
            calib_r = float(np.median([p[2].r_maj for p in plane_cands]))
            calib_ar = float(np.median([p[2].aspect for p in plane_cands]))
            return seed_pt[0], seed_pt[2].cx, seed_pt[2].cy, calib_r, calib_ar, win_start, win_end, method, min_track_cy

    else:
        # Deadlift (single or multi-rep)
        top1_t = float(ts[first_rep_k])
        top1_y = float(ys[first_rep_k])
        pre1_mask = (ts >= top1_t - 6.0) & (ts <= top1_t - 0.35)
        y_floor = float(np.percentile(ys[pre1_mask], 80)) if np.any(pre1_mask) else float(ys[0])
        thresh_floor = y_floor - 0.08 * max(10.0, y_floor - top1_y)

        start_k = first_rep_k
        while start_k > 0 and ys[start_k] < thresh_floor:
            start_k -= 1
        pull_t = float(ts[start_k])

        topn_t = float(ts[last_rep_k])
        end_k = last_rep_k
        while end_k < len(ts) - 1:
            if ys[end_k] >= thresh_floor and ts[end_k] > topn_t + 0.3:
                break
            if ts[end_k] - topn_t > 6.5:
                break
            end_k += 1

        win_start = max(0.0, pull_t - 1.0)
        win_end = min(meta.duration, float(ts[end_k]) + 0.55)

        if use_red and not is_multirep:
            seed_cands = [p for p in trk if max(0.0, pull_t - 1.6) <= p[1] <= pull_t]
            if not seed_cands:
                seed_cands = [trk[start_k]]
            plane_cands = [p for p in trk if win_start <= p[1] <= win_end and p[2].solidity >= 0.70]
            if not plane_cands:
                plane_cands = seed_cands
            seed_pt = max(seed_cands, key=lambda p: p[2].score * p[2].solidity)
            calib_r = float(np.median([p[2].r_maj for p in plane_cands]))
            calib_ar = float(np.median([p[2].aspect for p in plane_cands]))
            return seed_pt[0], seed_pt[2].cx, seed_pt[2].cy, calib_r, calib_ar, win_start, win_end, method, min_track_cy

    # Universal path (or concentric / multi-rep):
    # Calibrate r_outer and seed template ONLY on unclipped mid-lift frames (`cy - r > 8px`)!
    frame_lookup = {sfidx: (sfr, smot) for sfidx, _, sfr, smot in sampled_frames}
    in_win_pts = [
        (i, p) for i, p in enumerate(trk)
        if win_start <= p[1] <= win_end and p[2].mot_frac >= 0.35
    ]
    if not in_win_pts:
        in_win_pts = [(i, p) for i, p in enumerate(trk) if win_start <= p[1] <= win_end] or list(enumerate(trk))

    # Prefer unclipped frames with strong clearance from all 4 borders
    margin_req = 1.15 * med_r + 8.0
    unclipped = [
        (i, p) for i, p in in_win_pts
        if (p[2].cy - margin_req > 0.0)
        and (p[2].cy + margin_req < h)
        and (p[2].cx - margin_req > 0.0)
        and (p[2].cx + margin_req < w)
    ]
    if not unclipped:
        margin_req = med_r + 6.0
        unclipped = [
            (i, p) for i, p in in_win_pts
            if (p[2].cy - margin_req > 0.0)
            and (p[2].cy + margin_req < h)
            and (p[2].cx - margin_req > 0.0)
            and (p[2].cx + margin_req < w)
        ]
    if not unclipped:
        # Sort by best border clearance
        unclipped = sorted(
            in_win_pts,
            key=lambda ip: min(ip[1][2].cx, w - ip[1][2].cx, ip[1][2].cy, h - ip[1][2].cy),
            reverse=True,
        )[:max(3, len(in_win_pts) // 3)]

    # Compute local vertical speed in track to prefer crisp low-blur mid-lift/turnaround frames
    vy_trk = np.gradient(ys, np.maximum(ts, 1e-6)) if len(ts) >= 3 else np.zeros_like(ys)

    # Prefer frames well inside the active lift excursion (away from standing top-clipped frames)
    if lift_type in ("squat", "bench"):
        y_active_gate = float(np.min(ys)) + 0.45 * best_exc
        mid_lift_unclipped = [ip for ip in unclipped if ip[1][2].cy >= y_active_gate]
        if len(mid_lift_unclipped) >= 3:
            unclipped = mid_lift_unclipped
    else:
        y_active_gate = float(np.max(ys)) - 0.35 * best_exc
        mid_lift_unclipped = [ip for ip in unclipped if ip[1][2].cy <= y_active_gate]
        if len(mid_lift_unclipped) >= 3:
            unclipped = mid_lift_unclipped

    # Sample up to 9 unclipped calibration frames prioritized by low motion blur & high mot_frac
    scored_calib = sorted(
        unclipped,
        key=lambda ip: (
            ip[1][2].mot_frac / (1.0 + 0.008 * abs(float(vy_trk[ip[0]])))
            * min(1.0, (ip[1][2].cy - med_r) / 24.0)
        ),
        reverse=True,
    )
    calib_samples = scored_calib[:9]

    refined_list: list[tuple[float, float, int, float, float]] = []  # (r_outer, rim_score, fidx, hub_cx, hub_cy)
    aspects: list[float] = []
    for _, p in calib_samples:
        sfidx = p[0]
        if sfidx not in frame_lookup:
            continue
        sfr, smot = frame_lookup[sfidx]
        _, _, r_outer, rim_sc = _refine_outer_450mm_rim(
            sfr, smot, p[2].cx, p[2].cy, p[2].r_maj, aspect=p[2].aspect
        )
        refined_list.append((r_outer, max(1.0, rim_sc), sfidx, p[2].cx, p[2].cy))
        aspects.append(p[2].aspect)

    if refined_list:
        max_sc = max(item[1] for item in refined_list)
        strong = [item for item in refined_list if item[1] >= 0.72 * max_sc] or refined_list
        calib_r = float(np.median([item[0] for item in strong]))
        # Seed template on sharpest highest-scoring unclipped frame
        best_seed = max(strong, key=lambda item: item[1])
        seed_frame, seed_cx, seed_cy = best_seed[2], best_seed[3], best_seed[4]
        calib_ar = float(np.median(aspects)) if aspects else 0.95
    else:
        _, seed_pt = scored_calib[0]
        seed_frame, seed_cx, seed_cy = seed_pt[0], seed_pt[2].cx, seed_pt[2].cy
        calib_r = med_r
        calib_ar = float(np.median([p[2].aspect for p in trk]))

    return seed_frame, seed_cx, seed_cy, calib_r, calib_ar, win_start, win_end, method, min_track_cy


def _track_plate_window(
    proxy_path: Path,
    meta: VideoMeta,
    seed_frame: int,
    seed_cx: float,
    seed_cy: float,
    plate_radius_px: float,
    start_frame: int,
    end_frame: int,
    aspect_ratio: float = 0.75,
    min_expected_cy: Optional[float] = None,
) -> tuple[list[int], np.ndarray, np.ndarray]:
    """Track plate/bar-end center frame-by-frame across [start_frame, end_frame].

    Fuses bidirectional forward-backward Pyramid Lucas-Kanade optical flow with
    subpixel elliptical-interior masked Normalized Cross-Correlation anchored on the
    plate face / barbell hub (adapting safely when top-edge plate clipping occurs).
    """
    start_frame = max(0, min(start_frame, meta.nb_frames - 1))
    end_frame = max(start_frame, min(end_frame, meta.nb_frames - 1))
    seed_frame = max(start_frame, min(seed_frame, end_frame))

    # Read [start_frame, end_frame] sequentially once
    cap = cv2.VideoCapture(str(proxy_path))
    seek_f = max(0, start_frame - 4)
    cap.set(cv2.CAP_PROP_POS_FRAMES, seek_f)
    grays: dict[int, np.ndarray] = {}
    cur_f = seek_f
    while cur_f <= end_frame:
        ok, frame = cap.read()
        if not ok:
            break
        if cur_f >= start_frame:
            grays[cur_f] = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        cur_f += 1
    cap.release()

    if seed_frame not in grays or len(grays) < 3:
        raise RuntimeError(f"Failed to decode frames [{start_frame}, {end_frame}] around seed {seed_frame}")

    actual_end = max(grays.keys())
    actual_start = min(grays.keys())
    h, w = grays[seed_frame].shape[:2]

    near_top_border = (
        (min_expected_cy is not None and min_expected_cy < 0.85 * plate_radius_px + 20.0)
        or (seed_cy < 0.85 * plate_radius_px + 20.0)
        or (plate_radius_px > 0.18 * min(h, w))
    )

    if near_top_border:
        # Compact symmetric hub/sleeve patch so top-clipped standing squat frames track cleanly
        rx = max(14, min(46, int(round(0.42 * plate_radius_px * max(0.55, min(1.0, aspect_ratio))))))
        ry_hub = max(16, min(46, int(round(0.42 * plate_radius_px))))
        dy_off = 0.0
        half_h = ry_hub
        half_w = rx
    else:
        # Interior upper-biased elliptical patch strictly inside the plate face
        rx = max(12, int(round(0.46 * plate_radius_px * max(0.55, min(1.0, aspect_ratio)))))
        ry_up = max(14, int(round(0.70 * plate_radius_px)))
        ry_dn = max(10, int(round(0.38 * plate_radius_px)))
        dy_off = 0.5 * (ry_dn - ry_up)  # slightly upward bias
        half_h = (ry_up + ry_dn) // 2
        half_w = rx

    cx0 = int(round(np.clip(seed_cx, half_w + 1, w - half_w - 2)))
    cy0 = int(round(np.clip(seed_cy + dy_off, half_h + 1, h - half_h - 2)))
    tx0, ty0 = cx0 - half_w, cy0 - half_h
    tx1, ty1 = cx0 + half_w, cy0 + half_h
    tw, th = tx1 - tx0, ty1 - ty0

    seed_tmpl = grays[seed_frame][ty0:ty1, tx0:tx1].copy()
    yy, xx = np.ogrid[:th, :tw]
    ell = (((xx - tw / 2.0) / (tw / 2.0 + 1e-6)) ** 2 + ((yy - th / 2.0) / (th / 2.0 + 1e-6)) ** 2) <= 1.0
    tmpl_mask = (ell.astype(np.uint8) * 255)

    def _make_grid(center_x: float, center_y: float) -> np.ndarray:
        pts = []
        step_y = max(4, th // 7)
        step_x = max(4, tw // 7)
        for gy in range(3, th - 2, step_y):
            for gx in range(3, tw - 2, step_x):
                if ell[gy, gx]:
                    px_g = float(np.clip(center_x - tw / 2.0 + gx, 1.0, w - 2.0))
                    py_g = float(np.clip(center_y - th / 2.0 + gy, 1.0, h - 2.0))
                    pts.append([px_g, py_g])
        return np.array(pts, dtype=np.float32).reshape(-1, 1, 2)

    positions: dict[int, tuple[float, float]] = {}

    for direction in (-1, 1):
        rng = range(seed_frame, actual_start - 1, -1) if direction == -1 else range(seed_frame, actual_end + 1)
        px = float(tx0 + tw / 2.0)
        py = float(ty0 + th / 2.0)
        vx, vy = 0.0, 0.0
        prev_gray = grays[seed_frame]
        pts_prev = _make_grid(px, py)

        for idx in rng:
            if idx not in grays:
                continue
            cur_gray = grays[idx]
            if idx == seed_frame:
                positions[idx] = (seed_cx, seed_cy)
                prev_gray = cur_gray
                continue

            dx_lk, dy_lk = vx, vy
            lk_ok = False
            if len(pts_prev) >= 5:
                pts_next, st1, _ = cv2.calcOpticalFlowPyrLK(
                    prev_gray,
                    cur_gray,
                    pts_prev,
                    None,
                    winSize=(21, 21),
                    maxLevel=3,
                    criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
                )
                pts_back, st2, _ = cv2.calcOpticalFlowPyrLK(
                    cur_gray,
                    prev_gray,
                    pts_next,
                    None,
                    winSize=(21, 21),
                    maxLevel=3,
                    criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
                )
                fb_err = np.linalg.norm(pts_prev - pts_back, axis=2).reshape(-1)
                valid = (st1.reshape(-1) == 1) & (st2.reshape(-1) == 1) & (fb_err < 1.5)
                if np.sum(valid) >= 4:
                    deltas = (pts_next[valid] - pts_prev[valid]).reshape(-1, 2)
                    dx_lk = float(np.median(deltas[:, 0]))
                    dy_lk = float(np.median(deltas[:, 1]))
                    lk_ok = True

            min_y_lim = max(10.0, 0.40 * th) if near_top_border else (th / 2.0 + 1.0)
            pred_x = float(np.clip(px + dx_lk, tw / 2.0 + 1, w - tw / 2.0 - 2))
            pred_y = float(np.clip(py + dy_lk, min_y_lim, h - th / 2.0 - 2))

            sr = 12 if lk_ok else 22
            raw_y0 = int(round(pred_y - th / 2.0)) - sr
            raw_y1 = int(round(pred_y + th / 2.0)) + sr + 1
            x0 = max(0, int(round(pred_x - tw / 2.0)) - sr)
            y0 = max(0, raw_y0)
            x1 = min(w, int(round(pred_x + tw / 2.0)) + sr + 1)
            y1 = min(h, raw_y1)
            roi = cur_gray[y0:y1, x0:x1]

            # If near top border, trim top of template smoothly instead of dropping NCC
            t_top = max(0, -int(round(pred_y - th / 2.0))) if near_top_border else 0
            eff_tmpl = seed_tmpl[t_top:, :]
            eff_mask = tmpl_mask[t_top:, :]
            eff_th = eff_tmpl.shape[0]

            if eff_th >= 16 and roi.shape[0] >= eff_th and roi.shape[1] >= tw:
                res = cv2.matchTemplate(roi, eff_tmpl, cv2.TM_CCOEFF_NORMED, mask=eff_mask)
                res = np.nan_to_num(res, nan=-1.0, posinf=-1.0, neginf=-1.0)
                _, maxv, _, maxl = cv2.minMaxLoc(res)
                mx, my = maxl
                sdx, sdy = 0.0, 0.0
                if 1 <= mx < res.shape[1] - 1:
                    denom = res[my, mx - 1] - 2.0 * res[my, mx] + res[my, mx + 1]
                    if abs(denom) > 1e-6:
                        sdx = float(np.clip(0.5 * (res[my, mx - 1] - res[my, mx + 1]) / denom, -0.5, 0.5))
                if 1 <= my < res.shape[0] - 1:
                    denom = res[my - 1, mx] - 2.0 * res[my, mx] + res[my + 1, mx]
                    if abs(denom) > 1e-6:
                        sdy = float(np.clip(0.5 * (res[my - 1, mx] - res[my + 1, mx]) / denom, -0.5, 0.5))

                ncc_x = x0 + mx + sdx + tw / 2.0
                ncc_y = y0 + my + sdy + th / 2.0 - t_top
                jump = float(np.hypot(ncc_x - pred_x, ncc_y - pred_y))
                if maxv >= 0.68 and (not lk_ok or jump < 10.0):
                    w_ncc = 0.65 if maxv >= 0.82 else 0.35
                    new_px = w_ncc * ncc_x + (1.0 - w_ncc) * pred_x
                    new_py = w_ncc * ncc_y + (1.0 - w_ncc) * pred_y
                elif lk_ok:
                    new_px, new_py = pred_x, pred_y
                else:
                    new_px, new_py = ncc_x, ncc_y
            else:
                new_px, new_py = pred_x, pred_y

            vx = 0.5 * vx + 0.5 * (new_px - px)
            vy = 0.5 * vy + 0.5 * (new_py - py)
            px, py = new_px, new_py
            positions[idx] = (px + (seed_cx - cx0), py - dy_off)
            pts_prev = _make_grid(px, py)
            prev_gray = cur_gray

    ordered = sorted(positions.keys())
    x_arr = np.array([positions[i][0] for i in ordered], dtype=float)
    y_arr = np.array([positions[i][1] for i in ordered], dtype=float)
    return ordered, x_arr, y_arr


def _smooth_signal(values: np.ndarray, t: np.ndarray, fps: float, cutoff_hz: float = 5.5) -> np.ndarray:
    """Apply zero-lag 4th-order Butterworth low-pass filter (Savitzky-Golay fallback for short clips)."""
    n = len(values)
    if n < 7:
        return values.copy()

    # Check if VFR (irregular timestamps) -> resample uniformly, filter, then interpolate back
    diffs = np.diff(t)
    dt_med = float(np.median(diffs))
    eff_fps = (1.0 / dt_med) if dt_med > 1e-5 else fps
    is_vfr = np.max(np.abs(diffs - dt_med)) > 0.15 * dt_med

    if is_vfr:
        t_uni = np.arange(t[0], t[-1] + 0.5 * dt_med, dt_med)
        vals_uni = np.interp(t_uni, t, values)
    else:
        t_uni = t
        vals_uni = values

    nyq = 0.5 * eff_fps
    wn = min(0.85, cutoff_hz / max(1e-3, nyq))
    if len(vals_uni) >= 24:
        b, a = butter(4, wn, btype="low")
        padlen = min(3 * max(len(a), len(b)), len(vals_uni) - 1)
        filtered = filtfilt(b, a, vals_uni, padlen=padlen)
    else:
        win = min(len(vals_uni) if len(vals_uni) % 2 == 1 else len(vals_uni) - 1, 9)
        filtered = savgol_filter(vals_uni, max(5, win), 3) if win >= 5 else vals_uni.copy()

    if is_vfr:
        return np.interp(t, t_uni, filtered)
    return filtered


def _find_sticking_point(
    h_m: np.ndarray, vy_ms: np.ndarray, idx_start: int, idx_end: int
) -> tuple[float, float]:
    """Identify sticking-point velocity (m/s) and % ROM inside concentric [idx_start, idx_end]."""
    if idx_end <= idx_start + 2:
        v = float(np.min(vy_ms[idx_start : idx_end + 1]))
        return v, 50.0

    h_seg = h_m[idx_start : idx_end + 1]
    v_seg = vy_ms[idx_start : idx_end + 1]
    h0 = float(h_seg[0])
    rom = max(1e-4, float(np.max(h_seg) - h0))
    pct = np.clip((h_seg - h0) / rom * 100.0, 0.0, 100.0)

    # Search for genuine dip-rebound sticking region after first velocity peak
    first_peak_candidates = [
        k for k in range(1, len(v_seg) - 2)
        if 5.0 <= pct[k] <= 65.0 and v_seg[k] >= v_seg[k - 1] and v_seg[k] >= v_seg[k + 1]
    ]
    interior = np.where((pct >= 10.0) & (pct <= 88.0))[0]
    if len(interior) < 3:
        interior = np.arange(1, len(v_seg) - 1)

    if first_peak_candidates:
        p1 = first_peak_candidates[0]
        after = [k for k in interior if k > p1]
        if after:
            stick_k = min(after, key=lambda k: v_seg[k])
            post_stick = v_seg[stick_k:]
            # Genuine sticking valley followed by re-acceleration
            if len(post_stick) >= 2 and (
                v_seg[stick_k] < 0.90 * v_seg[p1] and np.max(post_stick) > max(0.05, v_seg[stick_k] * 1.08)
            ):
                return float(v_seg[stick_k]), float(pct[stick_k])

    # Monotonic / unimodal opener: search [10%, 88%] ROM so we avoid zero-crossing endpoints
    # while capturing true slowest active propulsion velocity (always <= peak, typically <= mean).
    mid_interior = np.where((pct >= 10.0) & (pct <= 88.0))[0]
    if len(mid_interior) >= 2:
        stick_k = int(mid_interior[int(np.argmin(v_seg[mid_interior]))])
    else:
        stick_k = int(interior[int(np.argmin(v_seg[interior]))])
    return float(v_seg[stick_k]), float(pct[stick_k])


def _detect_rep_turnarounds(
    h_m: np.ndarray, times: np.ndarray, fps: float, lift_type: LiftType
) -> list[tuple[int, float, float]]:
    """Detect all full rep turnarounds in a smoothed height signal.

    Returns list of `(turn_idx, primary_excursion_m, return_excursion_m)`.
    """
    n = len(h_m)
    if n < 12:
        return []
    win = max(3, int(round(0.75 * fps)))
    reps: list[tuple[int, float, float]] = []

    if lift_type in ("squat", "bench"):
        h_max_all = float(np.percentile(h_m, 95))
        h_min_all = float(np.min(h_m))
        span_all = max(0.05, h_max_all - h_min_all)
        min_drop = max(0.11, 0.42 * span_all)
        pre_n = max(6, int(round(4.5 * fps)))
        post_n = max(4, int(round(4.5 * fps)))

        raw_b: list[tuple[int, float, float]] = []
        for k in range(2, n - 2):
            lo = max(0, k - win)
            hi = min(n, k + win + 1)
            if h_m[k] > float(np.min(h_m[lo:hi])) + 1e-5:
                continue
            pre_lo = max(0, k - pre_n)
            if k <= pre_lo + 1:
                continue
            h_pre_max = float(np.max(h_m[pre_lo:k]))
            drop = h_pre_max - float(h_m[k])
            if drop < min_drop:
                continue
            post_hi = min(n, k + post_n + 1)
            if post_hi <= k + 1:
                continue
            rebound = float(np.max(h_m[k:post_hi])) - float(h_m[k])
            if rebound < max(0.030, 0.25 * drop):
                continue
            raw_b.append((k, drop, rebound))

        for k, drop, rebound in raw_b:
            if not reps:
                reps.append((k, drop, rebound))
                continue
            pk, pdrop, _ = reps[-1]
            between_max_h = float(np.max(h_m[pk : k + 1]))
            rise_between = between_max_h - float(h_m[pk])
            if times[k] - times[pk] < 1.3 or rise_between < 0.65 * max(drop, pdrop):
                if drop > pdrop:
                    reps[-1] = (k, drop, rebound)
            else:
                reps.append((k, drop, rebound))
    else:
        h_max_all = float(np.max(h_m))
        h_min_all = float(np.percentile(h_m, 10))
        span_all = max(0.05, h_max_all - h_min_all)
        min_rise = max(0.15, 0.42 * span_all)
        pre_n = max(6, int(round(5.5 * fps)))
        post_n = max(4, int(round(5.5 * fps)))

        raw_d: list[tuple[int, float, float]] = []
        for k in range(2, n - 1):
            lo = max(0, k - win)
            hi = min(n, k + win + 1)
            if h_m[k] < float(np.max(h_m[lo:hi])) - 1e-5:
                continue
            pre_lo = max(0, k - pre_n)
            if k <= pre_lo + 1:
                continue
            h_pre_min = float(np.min(h_m[pre_lo:k]))
            rise = float(h_m[k]) - h_pre_min
            if rise < min_rise:
                continue
            post_hi = min(n, k + post_n + 1)
            drop_after = float(h_m[k]) - float(np.min(h_m[k:post_hi])) if post_hi > k + 1 else 0.0
            raw_d.append((k, rise, drop_after))

        for k, rise, drop_after in raw_d:
            if not reps:
                reps.append((k, rise, drop_after))
                continue
            pk, prise, _ = reps[-1]
            between_min_h = float(np.min(h_m[pk : k + 1]))
            drop_between = float(h_m[pk]) - between_min_h
            if times[k] - times[pk] < 1.3 or drop_between < 0.65 * max(rise, prise):
                if rise > prise:
                    reps[-1] = (k, rise, drop_after)
            else:
                reps.append((k, rise, drop_after))

    return reps


def _segment_and_compute(
    frame_indices: list[int],
    times: np.ndarray,
    x_px: np.ndarray,
    y_px: np.ndarray,
    plate_radius_px: float,
    fps: float,
    lift_type: LiftType,
    outcome: AttemptOutcome,
    explicit_window: bool = False,
    plate_diameter_mm: Optional[float] = None,
) -> tuple[list[TrajectoryFrame], LiftMetrics]:
    """Smooth bar path, segment phases, and compute LiftMetrics per CONTRACT.md."""
    eff_plate_mm = _resolve_plate_diameter_mm(plate_diameter_mm)
    px_per_m = (2.0 * plate_radius_px) / (eff_plate_mm / 1000.0)
    x_s = _smooth_signal(x_px, times, fps, cutoff_hz=5.5)
    y_s = _smooth_signal(y_px, times, fps, cutoff_hz=5.5)
    vy_ms = -np.gradient(y_s, times) / px_per_m  # positive = UPWARD

    # Upward vertical height in meters (arbitrary offset before zeroing)
    h_m = -y_s / px_per_m
    n = len(times)
    rep_turnarounds = _detect_rep_turnarounds(h_m, times, fps, lift_type)
    is_multirep = len(rep_turnarounds) >= 2
    win_start_sec = float(times[0])
    win_end_sec = float(times[-1])

    if lift_type in ("squat", "bench"):
        if is_multirep:
            # Multi-rep set: compute LiftMetrics on the primary/final full rep while keeping
            # the full set trajectory tracked across all reps.
            sel_i = len(rep_turnarounds) - 1
            if outcome == "training":
                for ri in range(len(rep_turnarounds) - 1, -1, -1):
                    _, drop_r, reb_r = rep_turnarounds[ri]
                    if reb_r >= 0.72 * drop_r:
                        sel_i = ri
                        break
            idx_bot = rep_turnarounds[sel_i][0]
            prev_bot = rep_turnarounds[sel_i - 1][0] if sel_i > 0 else 0
            rep_bound_start = (
                prev_bot + int(np.argmax(h_m[prev_bot : idx_bot + 1]))
                if sel_i > 0
                else 0
            )
        else:
            rep_bound_start = 0
            # 1. Find bottom (first true turnaround after descent, avoiding post-miss collapse)
            search_end = n if explicit_window else max(10, int(0.92 * n))
            h_global_min = float(np.min(h_m[:search_end]))
            h_top_pre = float(np.percentile(h_m[: max(1, int(np.argmin(h_m[:search_end])))], 88))
            max_drop = max(0.05, h_top_pre - h_global_min)

            # Find onset of main descent
            first_desc = 0
            for k in range(search_end):
                if h_m[k] < h_top_pre - 0.30 * max_drop:
                    first_desc = k
                    break

            # Walk forward from descent to find first turnaround bottom (rebounds >= 3cm)
            idx_bot = int(np.argmin(h_m[:search_end]))
            run_min_h = h_m[first_desc]
            run_min_k = first_desc
            for k in range(first_desc, search_end):
                if h_m[k] < run_min_h:
                    run_min_h = h_m[k]
                    run_min_k = k
                elif (
                    h_m[k] - run_min_h >= 0.030
                    and (h_top_pre - run_min_h) >= 0.55 * max_drop
                ):
                    idx_bot = run_min_k
                    break

        h_bot = float(h_m[idx_bot])

        # Pre-lift top plateau before selected bottom
        pre_slice = h_m[rep_bound_start : max(rep_bound_start + 1, idx_bot)]
        h_top_pre = float(np.percentile(pre_slice, 88)) if len(pre_slice) else float(h_m[rep_bound_start])
        desc_rom_est = max(0.05, h_top_pre - h_bot)

        # 2. Descent start: walk backward from bottom to pre-lift top plateau
        idx_ecc_start = idx_bot
        while idx_ecc_start > rep_bound_start:
            if h_m[idx_ecc_start] >= h_top_pre - 0.014 and vy_ms[idx_ecc_start] > -0.045:
                break
            idx_ecc_start -= 1

        # 3. Bottom pause / amortization
        idx_pause_start = idx_bot
        while idx_pause_start > idx_ecc_start and (
            h_m[idx_pause_start] - h_bot < 0.012 or vy_ms[idx_pause_start] > -0.04
        ):
            idx_pause_start -= 1

        idx_con_start = idx_bot
        con_limit = n - 2
        if is_multirep and sel_i < len(rep_turnarounds) - 1:
            con_limit = min(con_limit, rep_turnarounds[sel_i + 1][0])
        while idx_con_start < con_limit and (
            (h_m[idx_con_start] - h_bot < 0.008 and vy_ms[idx_con_start] < 0.045)
            or vy_ms[idx_con_start] < 0.038
        ):
            idx_con_start += 1
        if idx_con_start >= n - 1:
            idx_con_start = min(n - 2, idx_bot)

        # 4. Concentric end / lockout (or miss termination)
        search_stop = n
        if is_multirep and sel_i < len(rep_turnarounds) - 1:
            search_stop = min(n, rep_turnarounds[sel_i + 1][0] + 1)

        if outcome == "miss":
            # For a missed squat/bench, find peak attempt before bar drops >2.2 cm or spotter takes over
            idx_con_end = idx_con_start
            best_h = h_m[idx_con_start]
            for k in range(idx_con_start, search_stop):
                if h_m[k] > best_h:
                    best_h = h_m[k]
                    idx_con_end = k
                # Spotter rescue or collapse: sharp reverse drop >2.2 cm or large horizontal rack shift
                if h_m[k] < best_h - 0.022 and k > idx_con_start + 3:
                    break
                if abs(x_s[k] - x_s[idx_bot]) / px_per_m > 0.14 and best_h - h_bot < 0.65 * desc_rom_est:
                    break
            idx_con_end = max(idx_con_start + 2, idx_con_end)
        else:
            # Good lift: climb until reaching >= 90% of eccentric ROM and velocity settles, before rack walk-in
            idx_con_end = idx_con_start
            target_h = h_bot + 0.90 * desc_rom_est
            for k in range(idx_con_start, search_stop):
                idx_con_end = k
                # Detect squat rack walk-in (horizontal movement back to hooks)
                if lift_type == "squat" and k > idx_con_start + 8:
                    horiz_shift_m = abs(x_s[k] - x_s[idx_bot]) / px_per_m
                    if h_m[k] >= h_bot + 0.85 * desc_rom_est and horiz_shift_m > 0.115:
                        idx_con_end = k - 1
                        break
                if h_m[k] >= target_h and vy_ms[k] <= 0.055:
                    if k + 2 >= search_stop or np.mean(vy_ms[k : min(search_stop, k + 3)]) <= 0.055:
                        break

        # Trim excessive setup/rack tail if auto-windowed (single-rep); for multi-rep keep full trajectory
        # and point liftWindowStartSec / liftWindowEndSec to the selected primary/final rep!
        if is_multirep:
            rep_win_start = max(rep_bound_start, idx_ecc_start - int(round(0.45 * fps)))
            max_tail = min(search_stop, idx_con_end + int(round(0.55 * fps)))
            rep_win_end = idx_con_end + 1
            while rep_win_end < max_tail:
                if lift_type == "squat" and abs(x_s[rep_win_end] - x_s[idx_bot]) / px_per_m > 0.16:
                    break
                rep_win_end += 1
            win_start_sec = float(times[rep_win_start])
            win_end_sec = float(times[max(rep_win_start, rep_win_end - 1)])
        elif not explicit_window:
            trim_start = max(0, idx_ecc_start - int(round(0.75 * fps)))
            if outcome == "miss":
                # Keep through collapse/bar drop up to ~1.8s after peak attempt, before spotter rack
                max_tail = min(n, idx_con_end + int(round(1.9 * fps)))
                trim_end = idx_con_end + 1
                while trim_end < max_tail:
                    if h_m[trim_end] > h_top_pre + 0.02 or abs(x_s[trim_end] - x_s[idx_bot]) / px_per_m > 0.14:
                        break
                    trim_end += 1
            else:
                max_tail = min(n, idx_con_end + int(round(0.60 * fps)))
                trim_end = idx_con_end + 1
                while trim_end < max_tail:
                    if lift_type == "squat" and abs(x_s[trim_end] - x_s[idx_bot]) / px_per_m > 0.16:
                        break
                    trim_end += 1
            if trim_end - trim_start >= 15:
                frame_indices = frame_indices[trim_start:trim_end]
                times = times[trim_start:trim_end]
                x_s = x_s[trim_start:trim_end]
                y_s = y_s[trim_start:trim_end]
                vy_ms = vy_ms[trim_start:trim_end]
                h_m = h_m[trim_start:trim_end]
                idx_ecc_start -= trim_start
                idx_pause_start = max(0, idx_pause_start - trim_start)
                idx_bot -= trim_start
                idx_con_start = max(idx_pause_start, idx_con_start - trim_start)
                idx_con_end = max(idx_con_start, min(len(times) - 1, idx_con_end - trim_start))
                n = len(times)
            win_start_sec = float(times[0])
            win_end_sec = float(times[-1])

        phases: list[LiftPhase] = []
        for k in range(n):
            if k < idx_ecc_start:
                phases.append("setup")
            elif k < idx_pause_start:
                phases.append("eccentric")
            elif k < idx_con_start:
                phases.append("pause")
            elif k <= idx_con_end:
                phases.append("concentric")
            else:
                phases.append("lockout")

        active_slice = slice(idx_ecc_start, idx_con_end + 1)
        ecc_slice = slice(idx_ecc_start, max(idx_ecc_start + 1, idx_pause_start))
        con_slice = slice(idx_con_start, min(n, idx_con_end + 1))

        h_min_ref = float(np.min(h_m[active_slice])) if is_multirep else float(np.min(h_m))
        x_origin = float(x_s[idx_ecc_start])
        rom_cm = float((np.max(h_m[active_slice]) - np.min(h_m[active_slice])) * 100.0)
        mean_ecc = float(np.mean(np.abs(vy_ms[ecc_slice]))) if idx_pause_start > idx_ecc_start else 0.0

    else:
        # Deadlift: floor -> concentric -> lockout -> return/drop (single or multi-rep)
        if is_multirep:
            sel_i = len(rep_turnarounds) - 1
            idx_top = rep_turnarounds[sel_i][0]
            prev_top = rep_turnarounds[sel_i - 1][0]
            rep_bound_start = prev_top + int(np.argmin(h_m[prev_top : idx_top + 1]))
        else:
            rep_bound_start = 0
            idx_top = int(np.argmax(h_m))

        h_top = float(h_m[idx_top])
        pre_slice = h_m[rep_bound_start : max(rep_bound_start + 1, idx_top)]
        h_floor = float(np.percentile(pre_slice, 15)) if len(pre_slice) else float(h_m[rep_bound_start])
        est_rom = max(0.05, h_top - h_floor)
        pk_est = float(np.max(vy_ms[rep_bound_start : idx_top + 1])) if idx_top >= rep_bound_start else 0.3
        v_gate = max(0.045, min(0.09, 0.18 * pk_est))

        # Pull starts when bar breaks floor with upward velocity
        idx_con_start = idx_top
        while idx_con_start > rep_bound_start:
            if h_m[idx_con_start] <= h_floor + 0.015 and vy_ms[idx_con_start] < v_gate:
                break
            idx_con_start -= 1

        # Concentric ends at top plateau
        idx_con_end = idx_con_start
        for k in range(idx_con_start, idx_top + 1):
            idx_con_end = k
            if h_m[k] >= h_floor + 0.96 * est_rom and vy_ms[k] <= v_gate:
                break

        # End of lockout hold (before bar is lowered/dropped back down)
        idx_lockout_end = idx_con_end
        while idx_lockout_end < n - 1:
            if h_m[idx_lockout_end] < h_floor + 0.75 * est_rom and vy_ms[idx_lockout_end] < -0.08:
                break
            idx_lockout_end += 1

        if is_multirep:
            rep_win_start = max(rep_bound_start, idx_con_start - int(round(0.60 * fps)))
            rep_win_end = n
            for k in range(idx_lockout_end, n):
                if h_m[k] <= h_floor + 0.03 * est_rom and k > idx_lockout_end + 3:
                    rep_win_end = min(n, k + int(round(0.35 * fps)))
                    break
            win_start_sec = float(times[rep_win_start])
            win_end_sec = float(times[max(rep_win_start, rep_win_end - 1)])
        elif not explicit_window:
            trim_start = max(0, idx_con_start - int(round(0.90 * fps)))
            trim_end = n
            # Stop right after bar settles back on floor
            for k in range(idx_lockout_end, n):
                if h_m[k] <= h_floor + 0.03 * est_rom and k > idx_lockout_end + 3:
                    trim_end = min(n, k + int(round(0.35 * fps)))
                    break
            if trim_end - trim_start >= 15:
                frame_indices = frame_indices[trim_start:trim_end]
                times = times[trim_start:trim_end]
                x_s = x_s[trim_start:trim_end]
                y_s = y_s[trim_start:trim_end]
                vy_ms = vy_ms[trim_start:trim_end]
                h_m = h_m[trim_start:trim_end]
                idx_con_start = max(0, idx_con_start - trim_start)
                idx_con_end = max(idx_con_start, min(len(times) - 1, idx_con_end - trim_start))
                idx_lockout_end = max(idx_con_end, min(len(times) - 1, idx_lockout_end - trim_start))
                n = len(times)
            win_start_sec = float(times[0])
            win_end_sec = float(times[-1])

        phases = []
        for k in range(n):
            if k < idx_con_start:
                phases.append("setup")
            elif k <= idx_con_end:
                phases.append("concentric")
            elif k <= idx_lockout_end:
                phases.append("lockout")
            else:
                phases.append("eccentric")

        active_slice = slice(idx_con_start, idx_con_end + 1)
        con_slice = active_slice
        h_min_ref = float(np.min(h_m[active_slice])) if is_multirep else float(np.min(h_m))
        x_origin = float(x_s[idx_con_start])
        rom_cm = float((np.max(h_m[active_slice]) - np.min(h_m[active_slice])) * 100.0)
        mean_ecc = 0.0

    x_cm_arr = (x_s - x_origin) / px_per_m * 100.0
    y_cm_arr = np.maximum(0.0, (h_m - h_min_ref) * 100.0)

    con_vy = vy_ms[con_slice]
    mean_con = float(np.mean(con_vy)) if len(con_vy) else 0.0
    peak_con = float(np.max(con_vy)) if len(con_vy) else 0.0
    min_con, stick_pct = _find_sticking_point(h_m, vy_ms, idx_con_start, idx_con_end)

    active_x_cm = x_cm_arr[active_slice]
    max_drift_cm = float(np.max(active_x_cm) - np.min(active_x_cm)) if len(active_x_cm) else 0.0

    con_start_sec = float(times[idx_con_start])
    con_end_sec = float(times[idx_con_end])
    con_dur = max(0.03, con_end_sec - con_start_sec)

    trajectory = [
        TrajectoryFrame(
            frame=int(frame_indices[k]),
            t=round(float(times[k]), 3),
            xPx=round(float(x_s[k]), 2),
            yPx=round(float(y_s[k]), 2),
            xCm=round(float(x_cm_arr[k]), 2),
            yCm=round(float(y_cm_arr[k]), 2),
            vyMs=round(float(vy_ms[k]), 3),
            phase=phases[k],
        )
        for k in range(n)
    ]

    metrics = LiftMetrics(
        meanConcentricVelMs=round(mean_con, 3),
        peakConcentricVelMs=round(peak_con, 3),
        minConcentricVelMs=round(min_con, 3),
        meanEccentricVelMs=round(mean_ecc, 3),
        concentricDurationSec=round(con_dur, 3),
        romCm=round(rom_cm, 2),
        maxHorizDriftCm=round(max_drift_cm, 2),
        stickingPointPctRom=round(stick_pct, 1),
        concentricStartSec=round(con_start_sec, 3),
        concentricEndSec=round(con_end_sec, 3),
        liftWindowStartSec=round(win_start_sec, 3),
        liftWindowEndSec=round(win_end_sec, 3),
    )
    return trajectory, metrics


def analyze_lift_auto(
    proxy_path: Path,
    lift_id: str,
    label: str,
    lift_type: LiftType,
    session_date: str,
    session_name: str,
    outcome: AttemptOutcome,
    attempt_num: Optional[int] = None,
    load_kg: Optional[float] = None,
    rpe: Optional[float] = None,
    notes: str = "",
    plate_diameter_mm: Optional[float] = None,
) -> LiftAnalysis:
    """Run full auto-calibrated CV analysis on an H.264 proxy MP4."""
    eff_plate_mm = _resolve_plate_diameter_mm(plate_diameter_mm)
    meta = probe_video_meta(proxy_path)
    seed_frame, cx, cy, rad, aspect, win_start, win_end, method, min_track_cy = _auto_detect_seed_and_window(
        proxy_path, meta, lift_type
    )

    pts_arr = np.array(meta.pts, dtype=float)
    f0 = int(np.searchsorted(pts_arr, win_start, side="left"))
    f1 = int(np.searchsorted(pts_arr, win_end, side="right")) - 1
    f0 = max(0, min(f0, seed_frame))
    f1 = min(meta.nb_frames - 1, max(f1, seed_frame))

    frame_indices, x_px, y_px = _track_plate_window(
        proxy_path,
        meta,
        seed_frame,
        cx,
        cy,
        rad,
        f0,
        f1,
        aspect_ratio=aspect,
        min_expected_cy=min_track_cy,
    )
    times = np.array([meta.pts[i] for i in frame_indices], dtype=float)
    trajectory, metrics = _segment_and_compute(
        frame_indices,
        times,
        x_px,
        y_px,
        rad,
        meta.fps,
        lift_type,
        outcome,
        explicit_window=False,
        plate_diameter_mm=eff_plate_mm,
    )

    px_per_m = (2.0 * rad) / (eff_plate_mm / 1000.0)
    calibration = CalibrationMeta(
        plateDiameterMm=round(eff_plate_mm, 2),
        plateCenterPx=(round(cx, 2), round(cy, 2)),
        plateRadiusPx=round(rad, 2),
        pxPerMeter=round(px_per_m, 2),
        videoWidth=meta.width,
        videoHeight=meta.height,
        fps=round(meta.fps, 3),
        method=method,  # type: ignore[arg-type]
    )
    return LiftAnalysis(
        id=lift_id,
        label=label,
        sessionDate=session_date,
        sessionName=session_name,
        liftType=lift_type,
        attemptNum=attempt_num,
        loadKg=load_kg,
        rpe=rpe,
        outcome=outcome,
        videoUrl=f"/api/media/{proxy_path.name}",
        metrics=metrics,
        calibration=calibration,
        trajectory=trajectory,
        notes=notes,
    )


def retrack_lift_manual(
    proxy_path: Path,
    existing: LiftAnalysis,
    plate_center_px: tuple[float, float],
    plate_radius_px: float,
    seed_frame: int,
    window_start_sec: Optional[float] = None,
    window_end_sec: Optional[float] = None,
    plate_diameter_mm: Optional[float] = None,
) -> LiftAnalysis:
    """Re-run CV tracking from a user-supplied plate calibration seed."""
    eff_plate_mm = _resolve_plate_diameter_mm(plate_diameter_mm)
    meta = probe_video_meta(proxy_path)
    pts_arr = np.array(meta.pts, dtype=float)
    seed_frame = max(0, min(seed_frame, meta.nb_frames - 1))
    seed_t = float(pts_arr[seed_frame])

    explicit_window = window_start_sec is not None and window_end_sec is not None
    if explicit_window:
        w_start = float(window_start_sec)  # type: ignore[arg-type]
        w_end = float(window_end_sec)  # type: ignore[arg-type]
    elif meta.duration <= 40.0:
        w_start = 0.0
        w_end = float(meta.duration)
    else:
        w_start = max(0.0, seed_t - 15.0)
        w_end = min(meta.duration, seed_t + 15.0)
    if w_end <= w_start:
        w_end = min(meta.duration, w_start + 2.0)

    f0 = int(np.searchsorted(pts_arr, w_start, side="left"))
    f1 = int(np.searchsorted(pts_arr, w_end, side="right")) - 1
    f0 = max(0, min(f0, seed_frame))
    f1 = min(meta.nb_frames - 1, max(f1, seed_frame))

    cx, cy = float(plate_center_px[0]), float(plate_center_px[1])
    rad = float(plate_radius_px)

    frame_indices, x_px, y_px = _track_plate_window(
        proxy_path, meta, seed_frame, cx, cy, rad, f0, f1, aspect_ratio=0.78
    )
    times = np.array([meta.pts[i] for i in frame_indices], dtype=float)
    trajectory, metrics = _segment_and_compute(
        frame_indices,
        times,
        x_px,
        y_px,
        rad,
        meta.fps,
        existing.liftType,
        existing.outcome,
        explicit_window=explicit_window,
        plate_diameter_mm=eff_plate_mm,
    )

    px_per_m = (2.0 * rad) / (eff_plate_mm / 1000.0)
    calibration = CalibrationMeta(
        plateDiameterMm=round(eff_plate_mm, 2),
        plateCenterPx=(round(cx, 2), round(cy, 2)),
        plateRadiusPx=round(rad, 2),
        pxPerMeter=round(px_per_m, 2),
        videoWidth=meta.width,
        videoHeight=meta.height,
        fps=round(meta.fps, 3),
        method="manual_seed",
    )
    return LiftAnalysis(
        id=existing.id,
        label=existing.label,
        sessionDate=existing.sessionDate,
        sessionName=existing.sessionName,
        liftType=existing.liftType,
        attemptNum=existing.attemptNum,
        loadKg=existing.loadKg,
        rpe=existing.rpe,
        outcome=existing.outcome,
        videoUrl=existing.videoUrl,
        metrics=metrics,
        calibration=calibration,
        trajectory=trajectory,
        notes=existing.notes,
    )
