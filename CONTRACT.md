# Lift Vision (`apps/lift-vision`) — Shared API & Data Contract (v1.2 OSS Portable)

Backend defaults to `http://127.0.0.1:8742` (`LIFT_VISION_BACKEND_HOST` / `LIFT_VISION_BACKEND_PORT`).
Frontend defaults to `http://127.0.0.1:5175` (`LIFT_VISION_WEB_HOST` / `LIFT_VISION_WEB_PORT`) with `/api` proxied to the backend.

All stored `LiftAnalysis` JSON values are strictly canonical SI (`kg`, `cm`, `m/s`, `mm`). Unit display conversion (`metric` vs `imperial`) happens purely at the UI layer using defaults from `GET /api/config`.

## JSON Schemas
```ts
export type LiftType = "squat" | "bench" | "deadlift";
export type AttemptOutcome = "good" | "miss" | "training";
export type LiftPhase = "setup" | "eccentric" | "pause" | "concentric" | "lockout";
export type UnitSystem = "metric" | "imperial";
export type VelocityUnit = "m/s" | "ft/s";

export interface StudioConfig {
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  plateDiameterMm: number;
  maxUploadMb: number;
}

export interface CalibrationMeta {
  plateDiameterMm: number;         // default 450 (IPF/Olympic standard)
  plateCenterPx: [number, number]; // [x, y] in proxy video pixel space
  plateRadiusPx: number;
  pxPerMeter: number;
  videoWidth: number;
  videoHeight: number;
  fps: number;
  method: "auto_hough" | "manual_seed";
}

export interface TrajectoryFrame {
  frame: number;
  t: number;        // seconds from start of clip
  xPx: number;      // tracked bar/plate center X in proxy pixels
  yPx: number;      // tracked bar/plate center Y in proxy pixels
  xCm: number;      // horizontal displacement from lift start (cm; + right, - left)
  yCm: number;      // vertical height above lowest point (cm; >= 0)
  vyMs: number;     // smoothed vertical velocity (m/s; + up, - down)
  phase: LiftPhase;
}

export interface LiftMetrics {
  meanConcentricVelMs: number;
  peakConcentricVelMs: number;
  minConcentricVelMs: number;
  meanEccentricVelMs: number;
  concentricDurationSec: number;
  romCm: number;
  maxHorizDriftCm: number;
  stickingPointPctRom: number;
  concentricStartSec: number;
  concentricEndSec: number;
  liftWindowStartSec: number;
  liftWindowEndSec: number;
}

export interface CameraAngle {
  angleId: string;                 // e.g. "primary" | "side"
  angleLabel: string;              // e.g. "Front/45" | "Side"
  videoUrl: string;                // "/api/media/<filename>.mp4"
  calibration: CalibrationMeta;
  trajectory: TrajectoryFrame[];
  metrics: LiftMetrics;
}

export interface LiftSummary {
  id: string;
  label: string;                   // e.g. "Squat 1"
  sessionDate: string;             // "2026-11-14"
  sessionName: string;             // e.g. "Spring Classic Meet"
  liftType: LiftType;
  attemptNum?: number;
  loadKg?: number | null;
  rpe?: number | null;
  outcome: AttemptOutcome;
  videoUrl: string;
  angleCount?: number;
  metrics: LiftMetrics;
}

export interface LiftAnalysis extends LiftSummary {
  calibration: CalibrationMeta;
  trajectory: TrajectoryFrame[];
  angles?: CameraAngle[];
  activeAngleId?: string;
  notes: string;
}
```

## Endpoints
- `GET /api/health` -> `{ "status": "ok", "liftCount": number }`
- `GET /api/config` -> `StudioConfig` (non-secret defaults loaded from `.env`)
- `GET /api/lifts` -> `LiftSummary[]`
- `GET /api/lifts/{id}` -> `LiftAnalysis`
- `DELETE /api/lifts/{id}` -> `{ "deleted": true, "id": string }` (removes analysis JSON + linked proxy MP4 files)
- `POST /api/lifts/{id}/retrack` -> body `{ "angleId"?: string, "plateCenterPx": [number, number], "plateRadiusPx": number, "seedFrame": number, "windowStartSec"?: number, "windowEndSec"?: number }` -> returns updated `LiftAnalysis`
- `POST /api/upload` -> multipart `file` (allowlisted video extensions + `maxUploadMb` cap, HTTP `413` if oversized) + form fields `label`, `liftType`, `loadKg?`, `rpe?`, `sessionDate?`, `sessionName?`, `outcome?`, `attemptNum?`, `notes?`, `attachToLiftId?`, `angleLabel?` -> returns `LiftAnalysis`
- `GET /api/media/{filename}` -> serves H.264 MP4 proxy with `Accept-Ranges: bytes` / `206 Partial Content` support.
