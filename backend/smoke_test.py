"""Isolated end-to-end HTTP smoke test for Lift Vision backend (CONTRACT v1.2 OSS Portable).

Spins up an isolated uvicorn instance on port 18743 using a temporary data directory so
neither a live running studio server (:8742) nor existing user data is ever modified.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

import cv2
import numpy as np

APP_ROOT = Path(__file__).resolve().parents[1]
if str(APP_ROOT) not in sys.path:
    sys.path.insert(0, str(APP_ROOT))

from backend.models import DeleteResponse, HealthResponse, LiftAnalysis, LiftSummary, StudioConfig

SMOKE_HOST = "127.0.0.1"
SMOKE_PORT = 18743
BASE_URL = f"http://{SMOKE_HOST}:{SMOKE_PORT}"


def _http_req(
    path: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    data: bytes | None = None,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read()


def _multipart_upload(
    fields: dict[str, str],
    file_field: str,
    filename: str,
    payload_bytes: bytes,
    content_type: str = "video/mp4",
) -> tuple[bytes, str]:
    boundary = f"----LiftVisionBoundary{uuid.uuid4().hex}"
    chunks: list[bytes] = []
    for key, val in fields.items():
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(f'Content-Disposition: form-data; name="{key}"\r\n\r\n{val}\r\n'.encode())
    chunks.append(f"--{boundary}\r\n".encode())
    chunks.append(
        f'Content-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n".encode()
    )
    chunks.append(payload_bytes)
    chunks.append(f"\r\n--{boundary}--\r\n".encode())
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def _create_synthetic_squat_clip(dst_path: Path) -> None:
    """Create a compact (<500 KB) synthetic calibrated-plate squat MP4 clip."""
    w, h, fps = 540, 720, 30.0
    raw_avi = dst_path.with_suffix(".avi")
    writer = cv2.VideoWriter(str(raw_avi), cv2.VideoWriter_fourcc(*"MJPG"), fps, (w, h))
    if not writer.isOpened():
        raise RuntimeError("Failed to open cv2.VideoWriter for synthetic test clip")

    # Smooth squat path: hold 18f, descend 30f (+160px), pause 6f, ascend 30f (-160px), hold 15f
    y_top = 240.0
    y_bot = 400.0
    ys: list[float] = []
    ys.extend([y_top] * 18)
    for t in np.linspace(0.0, np.pi, 30):
        ys.append(y_top + 0.5 * (1.0 - float(np.cos(t))) * (y_bot - y_top))
    ys.extend([y_bot] * 6)
    for t in np.linspace(0.0, np.pi, 30):
        ys.append(y_bot - 0.5 * (1.0 - float(np.cos(t))) * (y_bot - y_top))
    ys.extend([y_top] * 15)

    cx = 270
    rad = 62
    for idx, cy_f in enumerate(ys):
        frame = np.full((h, w, 3), 210, dtype=np.uint8)
        # Subtle stationary background rack upright for realism
        cv2.rectangle(frame, (110, 80), (132, 680), (90, 90, 95), -1)
        cv2.line(frame, (0, 680), (w, 680), (70, 70, 70), 4)

        cy = int(round(cy_f))
        cx_shift = cx + int(round(4.0 * np.sin(idx * 0.1)))
        # Vivid calibrated red outer plate + textured inner hub for Lucas-Kanade & NCC tracking
        cv2.circle(frame, (cx_shift, cy), rad, (25, 25, 215), -1)
        cv2.circle(frame, (cx_shift, cy), rad, (15, 15, 120), 3)
        cv2.circle(frame, (cx_shift, cy), 22, (70, 70, 75), -1)
        cv2.circle(frame, (cx_shift, cy), 10, (180, 180, 185), -1)
        cv2.line(frame, (cx_shift - 18, cy), (cx_shift + 18, cy), (220, 220, 220), 2)
        cv2.line(frame, (cx_shift, cy - 18), (cx_shift, cy + 18), (220, 220, 220), 2)
        writer.write(frame)
    writer.release()

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(raw_avi),
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "26",
            "-pix_fmt",
            "yuv420p",
            str(dst_path),
        ],
        check=True,
    )
    raw_avi.unlink(missing_ok=True)


def main() -> None:
    python_exe = sys.executable

    with tempfile.TemporaryDirectory(prefix="lift_vision_smoke_") as tmp_dir:
        tmp_root = Path(tmp_dir)
        data_dir = tmp_root / "data"
        proxies_dir = data_dir / "proxies"
        analyses_dir = data_dir / "analyses"

        env = os.environ.copy()
        env.update(
            {
                "LIFT_VISION_DATA_DIR": str(data_dir),
                "LIFT_VISION_BACKEND_HOST": SMOKE_HOST,
                "LIFT_VISION_BACKEND_PORT": str(SMOKE_PORT),
                "LIFT_VISION_UNIT_SYSTEM": "imperial",
                "LIFT_VISION_VELOCITY_UNIT": "ft/s",
                "LIFT_VISION_PLATE_DIAMETER_MM": "450",
                "LIFT_VISION_MAX_UPLOAD_MB": "1",
                "LIFT_VISION_ALLOWED_ORIGINS": "http://127.0.0.1:5175,http://localhost:5175",
            }
        )

        proc = subprocess.Popen(
            [
                python_exe,
                "-m",
                "uvicorn",
                "backend.server:app",
                "--host",
                SMOKE_HOST,
                "--port",
                str(SMOKE_PORT),
            ],
            cwd=str(APP_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        try:
            # 1. Wait for server & test GET /api/health
            ready = False
            for _ in range(40):
                try:
                    st, hdrs, raw = _http_req("/api/health", headers={"Origin": "http://127.0.0.1:5175"})
                    if st == 200:
                        health = HealthResponse.model_validate_json(raw.decode("utf-8"))
                        assert health.status == "ok" and health.liftCount == 0, health
                        assert hdrs.get("access-control-allow-origin") == "http://127.0.0.1:5175", hdrs
                        print(f"[PASS] GET /api/health -> {health.model_dump()} (CORS ok)")
                        ready = True
                        break
                except Exception:
                    time.sleep(0.25)
            if not ready:
                stderr_out = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
                raise RuntimeError(f"Smoke server failed to start on {BASE_URL}: {stderr_out}")

            # 2. GET /api/config
            st, _, raw = _http_req("/api/config")
            assert st == 200
            cfg = StudioConfig.model_validate_json(raw.decode("utf-8"))
            assert cfg.unitSystem == "imperial"
            assert cfg.velocityUnit == "ft/s"
            assert cfg.plateDiameterMm == 450.0
            assert cfg.maxUploadMb == 1
            print(f"[PASS] GET /api/config -> {cfg.model_dump()}")

            # 3. GET /api/lifts (empty state)
            st, _, raw = _http_req("/api/lifts")
            assert st == 200
            assert json.loads(raw.decode("utf-8")) == []
            print("[PASS] GET /api/lifts -> [] on fresh data dir")

            # 4. POST /api/upload bad extension -> 400
            bad_body, bad_ctype = _multipart_upload(
                {"label": "Bad Ext", "liftType": "squat"},
                "file",
                "malicious.txt",
                b"not a video",
                content_type="text/plain",
            )
            st_bad, _, raw_bad = _http_req(
                "/api/upload",
                method="POST",
                headers={"Content-Type": bad_ctype},
                data=bad_body,
            )
            assert st_bad == 400, f"Expected 400 for disallowed extension, got {st_bad}: {raw_bad}"
            print("[PASS] POST /api/upload disallowed extension -> HTTP 400")

            # 5. POST /api/upload oversized (> 1 MB) -> 413
            big_body, big_ctype = _multipart_upload(
                {"label": "Too Big", "liftType": "squat"},
                "file",
                "oversized.mp4",
                b"\x00" * (1_200_000),
            )
            st_big, _, raw_big = _http_req(
                "/api/upload",
                method="POST",
                headers={"Content-Type": big_ctype},
                data=big_body,
            )
            assert st_big == 413, f"Expected 413 for oversized upload, got {st_big}: {raw_big}"
            assert not list(proxies_dir.glob("*")) and not list(analyses_dir.glob("*"))
            print("[PASS] POST /api/upload oversized (>1 MB) -> HTTP 413 (no leaked artifacts)")

            # 6. POST /api/upload valid synthetic squat clip -> 200
            clip_path = tmp_root / "smoke_squat.mp4"
            _create_synthetic_squat_clip(clip_path)
            clip_bytes = clip_path.read_bytes()
            assert len(clip_bytes) < 1_000_000, f"Synthetic clip unexpectedly large: {len(clip_bytes)}"
            ok_body, ok_ctype = _multipart_upload(
                {
                    "label": "Smoke Squat 1",
                    "liftType": "squat",
                    "loadKg": "140",
                    "rpe": "8",
                    "sessionDate": "2026-12-04",
                    "sessionName": "Smoke Session",
                },
                "file",
                "smoke_squat.mp4",
                clip_bytes,
            )
            st_up, _, raw_up = _http_req(
                "/api/upload",
                method="POST",
                headers={"Content-Type": ok_ctype},
                data=ok_body,
            )
            assert st_up == 200, f"Expected 200 upload, got {st_up}: {raw_up}"
            uploaded = LiftAnalysis.model_validate_json(raw_up.decode("utf-8"))
            lift_id = uploaded.id
            assert uploaded.liftType == "squat" and uploaded.loadKg == 140.0
            assert uploaded.calibration.plateDiameterMm == 450.0
            assert len(uploaded.trajectory) >= 20
            assert uploaded.metrics.romCm >= 15.0
            print(
                f"[PASS] POST /api/upload valid clip -> id={lift_id}, "
                f"MCV={uploaded.metrics.meanConcentricVelMs}, ROM={uploaded.metrics.romCm}cm"
            )

            # 7. GET /api/lifts & GET /api/lifts/{id}
            st, _, raw = _http_req("/api/lifts")
            assert st == 200
            summaries = [LiftSummary.model_validate(item) for item in json.loads(raw.decode("utf-8"))]
            assert len(summaries) == 1 and summaries[0].id == lift_id
            st, _, raw = _http_req(f"/api/lifts/{lift_id}")
            assert st == 200
            LiftAnalysis.model_validate_json(raw.decode("utf-8"))
            print(f"[PASS] GET /api/lifts & GET /api/lifts/{lift_id}")

            # 8. GET /api/media/{filename} (200, 206, and traversal/suffix rejection)
            st, hdrs, _ = _http_req(f"/api/media/{lift_id}.mp4")
            assert st == 200 and hdrs.get("accept-ranges") == "bytes"
            st206, hdrs206, chunk = _http_req(f"/api/media/{lift_id}.mp4", headers={"Range": "bytes=0-1023"})
            assert st206 == 206 and len(chunk) == 1024
            assert hdrs206.get("content-range", "").startswith("bytes 0-1023/"), hdrs206

            for bad_media in ("not_a_video.txt", "..%2F..%2Fserver.py", "..%5C..%5Cconfig.py", "..%2Fsecret.mp4"):
                st_trav, _, _ = _http_req(f"/api/media/{bad_media}")
                assert st_trav in (400, 404), f"Traversal/bad media {bad_media} returned {st_trav}"
            print("[PASS] GET /api/media -> 200, 206 Range, and path-traversal/extension rejection")

            # 9. POST /api/lifts/{id}/retrack
            retrack_payload = json.dumps(
                {
                    "plateCenterPx": list(uploaded.calibration.plateCenterPx),
                    "plateRadiusPx": uploaded.calibration.plateRadiusPx,
                    "seedFrame": uploaded.trajectory[0].frame,
                    "windowStartSec": uploaded.metrics.liftWindowStartSec,
                    "windowEndSec": uploaded.metrics.liftWindowEndSec,
                }
            ).encode("utf-8")
            st_rt, _, raw_rt = _http_req(
                f"/api/lifts/{lift_id}/retrack",
                method="POST",
                headers={"Content-Type": "application/json"},
                data=retrack_payload,
            )
            assert st_rt == 200, f"Expected 200 retrack, got {st_rt}: {raw_rt}"
            retracked = LiftAnalysis.model_validate_json(raw_rt.decode("utf-8"))
            assert retracked.calibration.method == "manual_seed"
            assert retracked.metrics.romCm >= 15.0
            print(
                f"[PASS] POST /api/lifts/{lift_id}/retrack -> method={retracked.calibration.method}, "
                f"MCV={retracked.metrics.meanConcentricVelMs}, ROM={retracked.metrics.romCm}cm"
            )

            # 10. DELETE /api/lifts/{id}
            st_del, _, raw_del = _http_req(f"/api/lifts/{lift_id}", method="DELETE")
            assert st_del == 200, f"Expected 200 delete, got {st_del}: {raw_del}"
            del_res = DeleteResponse.model_validate_json(raw_del.decode("utf-8"))
            assert del_res.deleted is True and del_res.id == lift_id
            assert not (analyses_dir / f"{lift_id}.json").exists()
            assert not (proxies_dir / f"{lift_id}.mp4").exists()

            st_gone, _, _ = _http_req(f"/api/lifts/{lift_id}")
            assert st_gone == 404
            st_h2, _, raw_h2 = _http_req("/api/health")
            assert st_h2 == 200 and HealthResponse.model_validate_json(raw_h2.decode("utf-8")).liftCount == 0
            print(f"[PASS] DELETE /api/lifts/{lift_id} -> JSON & proxy removed cleanly")

            print("ALL ISOLATED SMOKE TESTS PASSED!")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


if __name__ == "__main__":
    main()
