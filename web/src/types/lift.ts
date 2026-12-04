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
  plateDiameterMm: number;
  plateCenterPx: [number, number];
  plateRadiusPx: number;
  pxPerMeter: number;
  videoWidth: number;
  videoHeight: number;
  fps: number;
  method: "auto_hough" | "manual_seed";
}

export interface TrajectoryFrame {
  frame: number;
  t: number;
  xPx: number;
  yPx: number;
  xCm: number;
  yCm: number;
  vyMs: number;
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
  angleId: string;
  angleLabel: string;
  videoUrl: string;
  calibration: CalibrationMeta;
  trajectory: TrajectoryFrame[];
  metrics: LiftMetrics;
}

export interface LiftSummary {
  id: string;
  label: string;
  sessionDate: string;
  sessionName: string;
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

export interface HealthResponse {
  status: string;
  liftCount: number;
}

export interface DeleteLiftResponse {
  deleted: boolean;
  id: string;
}

export interface RetrackRequest {
  angleId?: string;
  plateCenterPx: [number, number];
  plateRadiusPx: number;
  seedFrame: number;
  windowStartSec?: number;
  windowEndSec?: number;
}

export interface UploadLiftPayload {
  file: File;
  label: string;
  liftType: LiftType;
  loadKg?: number;
  rpe?: number;
  sessionDate?: string;
  attachToLiftId?: string;
  angleLabel?: string;
}

export type RailViewMode = "lift" | "session";
export type StageViewMode = "single" | "dual";
export type PlaybackSpeed = 0.25 | 0.5 | 1;

export interface OverlayFlags {
  path: boolean;
  plumb: boolean;
  plate: boolean;
  fullTrail: boolean;
}

export type StudioState =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly targetId?: string }
  | {
      readonly status: "empty";
      readonly lifts: LiftSummary[];
      readonly activeLift: null;
      readonly compareLift: null;
    }
  | {
      readonly status: "ready";
      readonly lifts: LiftSummary[];
      readonly activeLift: LiftAnalysis;
      readonly compareLift: LiftAnalysis | null;
    }
  | {
      readonly status: "retracking";
      readonly lifts: LiftSummary[];
      readonly activeLift: LiftAnalysis;
      readonly compareLift: LiftAnalysis | null;
      readonly seedFrame: number;
    }
  | {
      readonly status: "uploading";
      readonly lifts: LiftSummary[];
      readonly activeLift: LiftAnalysis | null;
      readonly compareLift: LiftAnalysis | null;
      readonly fileName: string;
    }
  | {
      readonly status: "error";
      readonly message: string;
      readonly lifts: LiftSummary[];
      readonly activeLift: LiftAnalysis | null;
      readonly compareLift: LiftAnalysis | null;
    };
