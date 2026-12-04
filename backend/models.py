"""Pydantic models matching apps/lift-vision/CONTRACT.md (v1.2 OSS Portable)."""
from typing import Literal, Optional, Tuple
from pydantic import BaseModel, Field

LiftType = Literal["squat", "bench", "deadlift"]
AttemptOutcome = Literal["good", "miss", "training"]
LiftPhase = Literal["setup", "eccentric", "pause", "concentric", "lockout"]
UnitSystem = Literal["metric", "imperial"]
VelocityUnit = Literal["m/s", "ft/s"]


class StudioConfig(BaseModel):
    unitSystem: UnitSystem = "metric"
    velocityUnit: VelocityUnit = "m/s"
    plateDiameterMm: float = Field(default=450.0, ge=200.0, le=600.0)
    maxUploadMb: int = Field(default=250, ge=1)


class CalibrationMeta(BaseModel):
    plateDiameterMm: float = Field(default=450.0, ge=200.0, le=600.0)
    plateCenterPx: Tuple[float, float]
    plateRadiusPx: float
    pxPerMeter: float
    videoWidth: int
    videoHeight: int
    fps: float
    method: Literal["auto_hough", "manual_seed"]


class TrajectoryFrame(BaseModel):
    frame: int
    t: float
    xPx: float
    yPx: float
    xCm: float
    yCm: float
    vyMs: float
    phase: LiftPhase


class LiftMetrics(BaseModel):
    meanConcentricVelMs: float
    peakConcentricVelMs: float
    minConcentricVelMs: float
    meanEccentricVelMs: float
    concentricDurationSec: float
    romCm: float
    maxHorizDriftCm: float
    stickingPointPctRom: float
    concentricStartSec: float
    concentricEndSec: float
    liftWindowStartSec: float
    liftWindowEndSec: float


class CameraAngle(BaseModel):
    angleId: str
    angleLabel: str
    videoUrl: str
    calibration: CalibrationMeta
    trajectory: list[TrajectoryFrame]
    metrics: LiftMetrics


class LiftSummary(BaseModel):
    id: str
    label: str
    sessionDate: str
    sessionName: str
    liftType: LiftType
    attemptNum: Optional[int] = None
    loadKg: Optional[float] = None
    rpe: Optional[float] = None
    outcome: AttemptOutcome
    videoUrl: str
    angleCount: Optional[int] = 1
    metrics: LiftMetrics


class LiftAnalysis(LiftSummary):
    calibration: CalibrationMeta
    trajectory: list[TrajectoryFrame]
    angles: Optional[list[CameraAngle]] = None
    activeAngleId: Optional[str] = None
    notes: str = ""


class RetrackRequest(BaseModel):
    angleId: Optional[str] = None
    plateCenterPx: Tuple[float, float] = Field(..., description="[x, y] in proxy video pixel space")
    plateRadiusPx: float = Field(..., gt=5.0)
    seedFrame: int = Field(..., ge=0)
    windowStartSec: Optional[float] = Field(default=None, ge=0.0)
    windowEndSec: Optional[float] = Field(default=None, gt=0.0)


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    liftCount: int


class DeleteResponse(BaseModel):
    deleted: bool = True
    id: str
