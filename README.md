# Lift Vision

**Local-first calibrated barbell path, velocity-based training (VBT), and multi-angle biomechanics studio for Squat, Bench Press, and Deadlift.**

Lift Vision automatically detects a calibrated weight plate in your lifting video, tracks its subpixel frame-by-frame trajectory using forward-backward Lucas-Kanade optical flow fused with masked Normalized Cross-Correlation, segments eccentric/pause/concentric/lockout phases, and computes VBT metrics locally—with zero cloud uploads.

---

## Features

- **Automatic Plate Calibration & Tracking:** Detects calibrated 450 mm plates (or custom diameters via `.env`) and switches seamlessly to manual click-and-drag seed recalibration when camera angles are oblique or obstructed.
- **VBT Biomechanics Telemetry:** Computes mean concentric velocity (MCV), peak/min concentric velocity, eccentric velocity, ROM, horizontal bar drift, and sticking point (% ROM).
- **Multi-Angle Camera Sync:** Attach multiple angles (e.g., Front/45° + Side) to the same attempt via the Studio UI or batch CLI pairing.
- **Side-by-Side Comparison:** Overlay and delta-compare any two attempts or sessions directly in the browser.
- **Metric & Imperial Support:** Canonical SI storage (`kg`, `cm`, `m/s`) with configurable UI defaults (`LIFT_VISION_UNIT_SYSTEM`, `LIFT_VISION_VELOCITY_UNIT`).
- **100% Local-First:** Videos, transcoded H.264 proxies, and JSON analyses never leave your machine.

---

## Prerequisites

- **Python** 3.10+
- **Node.js** 18+ and npm
- **FFmpeg** (`ffmpeg` and `ffprobe` available on `PATH`):
  - **macOS:** `brew install ffmpeg`
  - **Ubuntu / Debian:** `sudo apt install ffmpeg`
  - **Windows:** `winget install Gyan.FFmpeg`

---

## Quickstart

### 1. Configure environment

```bash
cp .env.example .env
```

Adjust units (`metric` vs `imperial`), plate diameter (`450` mm standard), or ports if needed.

### 2. Create Python virtual environment & install backend dependencies

**macOS / Linux:**
```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

**Windows (PowerShell):**
```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

### 3. Install frontend dependencies

```bash
cd web
npm install
cd ..
```

### 4. Launch Lift Vision Studio

**macOS / Linux:**
```bash
chmod +x start.sh
./start.sh
```

**Windows (PowerShell):**
```powershell
.\start.ps1
```

Open `http://127.0.0.1:5175` in your browser and upload your first clip or batch-ingest a folder below.

---

## Filming Guidelines for Best Tracking Accuracy

1. **Camera Angle:** Set your tripod at a **90° side profile** (or clean ~45° front-three-quarter angle) at roughly hip/bar height so the circular outer plate face stays unoccluded throughout the lift.
2. **Frame Rate:** **60 FPS** provides sharper velocity differentiation and tighter sticking-point detection than 30 FPS.
3. **Stability:** Use a tripod or stable shelf—handheld camera shake directly adds noise to horizontal drift and vertical velocity.
4. **Calibrated Plate:** Ensure the full outer edge of a standard **450 mm** (20 kg / 25 kg / 45 lb bumper or calibrated steel) plate is visible inside the frame during the active rep.
5. **Manual Seed Override:** If lighting, spotters, or rack uprights cause auto-detection to drift on a clip, click **Calibrate** in the Studio UI to seed the exact plate circle and frame window.

---

## Batch Folder Ingest & Multi-Angle Pairing

Use `backend.ingest_folder` to batch-process a directory of clips (defaults to `LIFT_VISION_VIDEOS_DIR`):

```bash
# Infer lift types from filenames (`squat`, `bench`, `deadlift`) and auto-pair multi-angle clips
python -m backend.ingest_folder --dir ./my_clips --session-name "Friday Heavy Session" --session-date 2026-12-04

# Preview discovered lifts & angle pairings without transcoding
python -m backend.ingest_folder --dir ./my_clips --dry-run

# Or drive batch ingest from a structured JSON manifest
python -m backend.ingest_folder --manifest ./session_manifest.json
```

### Automatic Multi-Angle Filename Pairing

Files sharing the same base stem with recognized angle suffixes (`_side`, `_phone`, `_front`, `_back`, `_rear`, `_45`, `_45deg`, `_left`, `_right`, `_cam1`, `_cam2`, `_angle1`, `_angle2`) are automatically grouped into a single multi-angle lift:

- `squat1.mp4` + `squat1_side.mp4` -> `Squat1` with **Primary** and **Side** angles
- `deadlift_top.mov` + `deadlift_top_phone.mov` -> `Deadlift Top` with **Primary** and **Phone** angles

### Optional JSON Manifest Format

```json
{
  "sessionName": "Spring Classic Meet",
  "sessionDate": "2026-11-14",
  "outcome": "good",
  "lifts": [
    {
      "label": "Squat 1",
      "liftType": "squat",
      "attemptNum": 1,
      "loadKg": 180,
      "rpe": 8.0,
      "angles": [
        { "file": "squat1.mp4", "angleLabel": "Front/45" },
        { "file": "squat1_side.mp4", "angleLabel": "Side" }
      ]
    }
  ]
}
```

---

## Configuration (`.env`)

| Variable | Default | Description |
| :--- | :--- | :--- |
| `LIFT_VISION_UNIT_SYSTEM` | `metric` | Default UI display units (`metric` or `imperial`) |
| `LIFT_VISION_VELOCITY_UNIT` | `m/s` | Default velocity display unit (`m/s` or `ft/s`) |
| `LIFT_VISION_PLATE_DIAMETER_MM` | `450` | Reference plate outer diameter in mm (`200`–`600`) |
| `LIFT_VISION_DATA_DIR` | `./data` | Directory storing `proxies/` and `analyses/` JSONs |
| `LIFT_VISION_VIDEOS_DIR` | `./data/videos` | Default input directory for `ingest_folder.py` |
| `LIFT_VISION_BACKEND_HOST` | `127.0.0.1` | FastAPI bind host |
| `LIFT_VISION_BACKEND_PORT` | `8742` | FastAPI bind port |
| `LIFT_VISION_WEB_HOST` | `127.0.0.1` | Vite dev server bind host |
| `LIFT_VISION_WEB_PORT` | `5175` | Vite dev server bind port |
| `LIFT_VISION_ALLOWED_ORIGINS` | `http://127.0.0.1:5175,...` | Comma-separated CORS allowlist |
| `LIFT_VISION_ALLOW_TUNNEL_HOSTS` | `false` | Allow external Host headers (enable only behind a private tunnel) |
| `LIFT_VISION_MAX_UPLOAD_MB` | `250` | Maximum allowed upload size per video file (MB) |

---

## Security & Privacy Notes

- **No Authentication:** Lift Vision is designed as a **single-user, local-first** workstation tool with zero built-in user authentication. Keep `LIFT_VISION_BACKEND_HOST` and `LIFT_VISION_WEB_HOST` bound to `127.0.0.1`.
- **Remote Tunnel Access:** Keep `LIFT_VISION_ALLOW_TUNNEL_HOSTS=false` for local use to block DNS-rebinding attacks. Only set it to `true` when tunneling intentionally behind an authenticated access proxy (such as Tailscale or Cloudflare Access).
- **Upload Guardrails:** `POST /api/upload` restricts uploads to allowlisted video extensions (`.mp4`, `.mov`, `.m4v`, `.webm`, `.mkv`, `.avi`) and enforces `LIFT_VISION_MAX_UPLOAD_MB` via streaming chunk checks (`HTTP 413` on overflow).
- **Path Traversal Protection:** Media streaming (`GET /api/media/{filename}`) and lift deletion (`DELETE /api/lifts/{id}`) enforce strict filename allowlists and resolved directory containment checks.

---

## API Contract & Verification

See [CONTRACT.md](./CONTRACT.md) for full JSON schemas and endpoint specifications. To run the isolated backend smoke test suite:

```bash
python -m backend.smoke_test
```

## License

[MIT](./LICENSE)
