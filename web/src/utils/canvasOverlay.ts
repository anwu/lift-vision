import type {
  CameraAngle,
  OverlayFlags,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import {
  VELOCITY_HEX,
  distanceUnitLabel,
  formatDistance,
  formatPlateDiameter,
  formatVelocityWithUnit,
  velocityColor,
} from "./format";
import {
  computePlumbOriginPx,
  findMaxDriftFrame,
  findStickingPointFrame,
  interpolateFrameAtTime,
} from "./kinematics";

export interface DraftCircle {
  centerX: number;
  centerY: number;
  radiusPx: number;
}

export interface CanvasRenderParams {
  canvas: HTMLCanvasElement;
  angle: CameraAngle;
  timeSec: number;
  fittedWidth: number;
  fittedHeight: number;
  coordW: number;
  coordH: number;
  overlays: OverlayFlags;
  isCalibrating: boolean;
  draftCircle: DraftCircle | null;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
}

export function renderAngleOverlay({
  canvas,
  angle,
  timeSec,
  fittedWidth,
  fittedHeight,
  coordW,
  coordH,
  overlays,
  isCalibrating,
  draftCircle,
  unitSystem,
  velocityUnit,
}: CanvasRenderParams): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round(fittedWidth * dpr);
  const targetH = Math.round(fittedHeight * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, targetW, targetH);

  const scaleX = fittedWidth / coordW;
  const scaleY = fittedHeight / coordH;
  const uiScale = Math.min(1, Math.max(0.72, fittedWidth / 280));
  const invScale = uiScale / Math.max(0.01, (scaleX + scaleY) / 2);

  ctx.setTransform(dpr * scaleX, 0, 0, dpr * scaleY, 0, 0);

  const pts = angle.trajectory;
  const cal = angle.calibration;
  const plumbOrigin = computePlumbOriginPx(pts, cal.pxPerMeter);
  const stickingFrame = findStickingPointFrame(angle);
  const maxDriftFrame = findMaxDriftFrame(angle);
  const distUnit = distanceUnitLabel(unitSystem);

  // 1. Midfoot reference plumb line (x = 0)
  if (overlays.plumb && plumbOrigin) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
    ctx.lineWidth = 1 * invScale;
    ctx.setLineDash([5 * invScale, 5 * invScale]);
    ctx.beginPath();
    ctx.moveTo(plumbOrigin.originXPx, 0);
    ctx.lineTo(plumbOrigin.originXPx, coordH);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
    const tickHalf = 10 * invScale;
    ctx.beginPath();
    ctx.moveTo(plumbOrigin.originXPx - tickHalf, plumbOrigin.lowestYPx);
    ctx.lineTo(plumbOrigin.originXPx + tickHalf, plumbOrigin.lowestYPx);
    ctx.stroke();

    if (cal.pxPerMeter > 10) {
      const px5Cm = (cal.pxPerMeter / 100) * 5;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      for (const dir of [-1, 1]) {
        const tx = plumbOrigin.originXPx + dir * px5Cm;
        ctx.beginPath();
        ctx.moveTo(tx, plumbOrigin.lowestYPx - 5 * invScale);
        ctx.lineTo(tx, plumbOrigin.lowestYPx + 5 * invScale);
        ctx.stroke();
      }
    }

    ctx.fillStyle = "rgba(244, 244, 245, 0.55)";
    ctx.font = `500 ${10 * invScale}px "JetBrains Mono", monospace`;
    ctx.fillText(`0 ${distUnit}`, plumbOrigin.originXPx + 6 * invScale, 16 * invScale);
    ctx.restore();
  }

  // 2. Calibrated plate circle
  if (overlays.plate && cal.plateRadiusPx > 2) {
    const [cx, cy] = cal.plateCenterPx;
    const r = cal.plateRadiusPx;
    ctx.save();
    ctx.strokeStyle = isCalibrating
      ? "rgba(255, 255, 255, 0.22)"
      : "rgba(255, 255, 255, 0.36)";
    ctx.lineWidth = 1.25 * invScale;
    ctx.setLineDash([4 * invScale, 4 * invScale]);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([]);
    const arm = 6 * invScale;
    ctx.beginPath();
    ctx.moveTo(cx - arm, cy);
    ctx.lineTo(cx + arm, cy);
    ctx.moveTo(cx, cy - arm);
    ctx.lineTo(cx, cy + arm);
    ctx.stroke();

    ctx.fillStyle = "rgba(244, 244, 245, 0.7)";
    ctx.font = `500 ${10 * invScale}px "JetBrains Mono", monospace`;
    ctx.fillText(
      `${formatPlateDiameter(cal.plateDiameterMm, unitSystem)} · ${Math.round(cal.pxPerMeter)} px/m`,
      cx - r,
      Math.max(14 * invScale, cy - r - 6 * invScale),
    );
    ctx.restore();
  }

  // 3. Calibrated 2D Bar-Path Trajectory + Markers
  if (overlays.path && pts.length > 1) {
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
    ctx.lineWidth = 1.5 * invScale;
    ctx.beginPath();
    ctx.moveTo(pts[0].xPx, pts[0].yPx);
    for (let i = 1; i < pts.length; i += 1) {
      ctx.lineTo(pts[i].xPx, pts[i].yPx);
    }
    ctx.stroke();
    ctx.restore();

    const limitT = overlays.fullTrail ? pts[pts.length - 1].t : timeSec;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2.8 * invScale;

    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.t > limitT) break;
      ctx.strokeStyle = velocityColor(b.vyMs, b.phase);
      ctx.beginPath();
      ctx.moveTo(a.xPx, a.yPx);
      ctx.lineTo(b.xPx, b.yPx);
      ctx.stroke();
    }
    ctx.restore();

    if (maxDriftFrame && plumbOrigin) {
      ctx.save();
      ctx.strokeStyle = "rgba(244, 244, 245, 0.45)";
      ctx.lineWidth = 1 * invScale;
      ctx.setLineDash([2 * invScale, 2 * invScale]);
      ctx.beginPath();
      ctx.moveTo(plumbOrigin.originXPx, maxDriftFrame.yPx);
      ctx.lineTo(maxDriftFrame.xPx, maxDriftFrame.yPx);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.fillStyle = "#F4F4F5";
      ctx.beginPath();
      ctx.arc(
        maxDriftFrame.xPx,
        maxDriftFrame.yPx,
        2.5 * invScale,
        0,
        Math.PI * 2,
      );
      ctx.fill();

      const driftText = formatDistance(maxDriftFrame.xCm, unitSystem, 1, true);
      ctx.font = `500 ${10 * invScale}px "JetBrains Mono", monospace`;
      const goLeft = maxDriftFrame.xPx > coordW * 0.68;
      ctx.textAlign = goLeft ? "right" : "left";
      ctx.fillStyle = "rgba(244, 244, 245, 0.85)";
      ctx.fillText(
        driftText,
        maxDriftFrame.xPx + (goLeft ? -8 : 8) * invScale,
        maxDriftFrame.yPx - 5 * invScale,
      );
      ctx.restore();
    }

    if (stickingFrame) {
      const reached = overlays.fullTrail || timeSec >= stickingFrame.t;
      ctx.save();
      ctx.globalAlpha = reached ? 1 : 0.35;
      ctx.strokeStyle = VELOCITY_HEX.grind;
      ctx.lineWidth = 1.5 * invScale;
      const arm = 8 * invScale;
      const sx = stickingFrame.xPx;
      const sy = stickingFrame.yPx;
      ctx.beginPath();
      ctx.moveTo(sx - arm, sy);
      ctx.lineTo(sx + arm, sy);
      ctx.moveTo(sx, sy - arm);
      ctx.lineTo(sx, sy + arm);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(sx, sy, 4.5 * invScale, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = "#FCA5A5";
      ctx.font = `500 ${10 * invScale}px "JetBrains Mono", monospace`;
      ctx.fillText(
        `SP ${formatVelocityWithUnit(angle.metrics.minConcentricVelMs, velocityUnit)}`,
        sx + 10 * invScale,
        sy + 3 * invScale,
      );
      ctx.restore();
    }

    const sample = interpolateFrameAtTime(pts, timeSec);
    if (sample) {
      const liveColor = velocityColor(sample.vyMs, sample.phase);
      ctx.save();
      ctx.strokeStyle = liveColor;
      ctx.lineWidth = 2 * invScale;
      ctx.beginPath();
      ctx.arc(sample.xPx, sample.yPx, 11 * invScale, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = "#F4F4F5";
      ctx.beginPath();
      ctx.arc(sample.xPx, sample.yPx, 2.5 * invScale, 0, Math.PI * 2);
      ctx.fill();

      const hudText = formatVelocityWithUnit(sample.vyMs, velocityUnit, 2, true);
      ctx.font = `600 ${11 * invScale}px "JetBrains Mono", monospace`;
      const padX = 6 * invScale;
      const textW = ctx.measureText(hudText).width;
      const boxW = textW + padX * 2;
      const boxH = 18 * invScale;
      const placeLeft = sample.xPx + 16 * invScale + boxW > coordW - 8 * invScale;
      const bx = placeLeft
        ? sample.xPx - 16 * invScale - boxW
        : sample.xPx + 16 * invScale;
      const by = Math.max(
        6 * invScale,
        Math.min(coordH - boxH - 6 * invScale, sample.yPx - boxH / 2),
      );

      ctx.fillStyle = "rgba(9, 9, 11, 0.86)";
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
      ctx.lineWidth = 1 * invScale;
      ctx.strokeRect(bx, by, boxW, boxH);

      ctx.fillStyle = liveColor;
      ctx.fillText(hudText, bx + padX, by + 12.5 * invScale);
      ctx.restore();
    }
  }

  // 4. Interactive Calibration Draft Overlay (plate circle drag)
  if (isCalibrating && draftCircle) {
    const { centerX, centerY, radiusPx } = draftCircle;
    const plateDiameterM =
      (Number.isFinite(cal.plateDiameterMm) && cal.plateDiameterMm > 0
        ? cal.plateDiameterMm
        : 450) / 1000;
    const impliedPxPerM = (radiusPx * 2) / plateDiameterM;
    ctx.save();
    ctx.strokeStyle = VELOCITY_HEX.moderate;
    ctx.lineWidth = 2 * invScale;
    ctx.beginPath();
    ctx.arc(centerX, centerY, radiusPx, 0, Math.PI * 2);
    ctx.stroke();

    const arm = 8 * invScale;
    ctx.beginPath();
    ctx.moveTo(centerX - arm, centerY);
    ctx.lineTo(centerX + arm, centerY);
    ctx.moveTo(centerX, centerY - arm);
    ctx.lineTo(centerX, centerY + arm);
    ctx.stroke();

    ctx.setLineDash([3 * invScale, 3 * invScale]);
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.lineTo(centerX + radiusPx, centerY);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.fillStyle = VELOCITY_HEX.moderate;
    ctx.font = `500 ${11 * invScale}px "JetBrains Mono", monospace`;
    ctx.fillText(
      `r ${radiusPx.toFixed(1)} px · ${Math.round(impliedPxPerM)} px/m`,
      centerX - radiusPx,
      Math.max(16 * invScale, centerY - radiusPx - 8 * invScale),
    );
    ctx.restore();
  }
}
