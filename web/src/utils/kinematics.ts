import type { LiftMetrics, LiftPhase, TrajectoryFrame } from "../types/lift";

type TrajectoryContainer = {
  trajectory: TrajectoryFrame[];
  metrics: LiftMetrics;
};

export interface InterpolatedSample {
  frame: number;
  t: number;
  xPx: number;
  yPx: number;
  xCm: number;
  yCm: number;
  vyMs: number;
  phase: LiftPhase;
}

export function interpolateFrameAtTime(
  trajectory: TrajectoryFrame[],
  t: number,
): InterpolatedSample | null {
  if (trajectory.length === 0) return null;
  if (t <= trajectory[0].t) {
    return trajectory[0];
  }
  const last = trajectory[trajectory.length - 1];
  if (t >= last.t) {
    return last;
  }

  let lo = 0;
  let hi = trajectory.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (trajectory[mid].t <= t) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const a = trajectory[lo];
  const b = trajectory[hi];
  const span = b.t - a.t;
  const alpha = span > 1e-6 ? Math.min(1, Math.max(0, (t - a.t) / span)) : 0;

  return {
    frame: Math.round(a.frame + (b.frame - a.frame) * alpha),
    t,
    xPx: a.xPx + (b.xPx - a.xPx) * alpha,
    yPx: a.yPx + (b.yPx - a.yPx) * alpha,
    xCm: a.xCm + (b.xCm - a.xCm) * alpha,
    yCm: a.yCm + (b.yCm - a.yCm) * alpha,
    vyMs: a.vyMs + (b.vyMs - a.vyMs) * alpha,
    phase: alpha < 0.5 ? a.phase : b.phase,
  };
}

export interface PlumbOriginPx {
  originXPx: number;
  lowestYPx: number;
}

export function computePlumbOriginPx(
  trajectory: TrajectoryFrame[],
  pxPerMeter: number,
): PlumbOriginPx | null {
  if (trajectory.length === 0) return null;
  if (pxPerMeter <= 1) {
    const first = trajectory[0];
    let maxY = first.yPx;
    for (const pt of trajectory) {
      if (pt.yPx > maxY) maxY = pt.yPx;
    }
    return { originXPx: first.xPx, lowestYPx: maxY };
  }

  const pxPerCm = pxPerMeter / 100;
  let sumX0 = 0;
  let sumY0 = 0;
  for (const pt of trajectory) {
    sumX0 += pt.xPx - pt.xCm * pxPerCm;
    sumY0 += pt.yPx + pt.yCm * pxPerCm;
  }
  return {
    originXPx: sumX0 / trajectory.length,
    lowestYPx: sumY0 / trajectory.length,
  };
}

export function findStickingPointFrame(lift: TrajectoryContainer): TrajectoryFrame | null {
  const { trajectory, metrics } = lift;
  if (trajectory.length === 0) return null;

  const concentricFrames = trajectory.filter(
    (f) =>
      f.phase === "concentric" ||
      (f.t >= metrics.concentricStartSec && f.t <= metrics.concentricEndSec),
  );
  const pool = concentricFrames.length > 0 ? concentricFrames : trajectory;

  let best = pool[0];
  let bestDist = Math.abs(best.vyMs - metrics.minConcentricVelMs);
  for (const pt of pool) {
    const dist = Math.abs(pt.vyMs - metrics.minConcentricVelMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = pt;
    }
  }
  return best;
}

export function findMaxDriftFrame(lift: TrajectoryContainer): TrajectoryFrame | null {
  const { trajectory, metrics } = lift;
  if (trajectory.length === 0) return null;

  const active = trajectory.filter(
    (f) => f.t >= metrics.liftWindowStartSec && f.t <= metrics.liftWindowEndSec,
  );
  const pool = active.length > 0 ? active : trajectory;

  let best = pool[0];
  let bestAbs = Math.abs(best.xCm);
  for (const pt of pool) {
    const absX = Math.abs(pt.xCm);
    if (absX > bestAbs) {
      bestAbs = absX;
      best = pt;
    }
  }
  return best;
}

export interface NormalizedPathPoint {
  xCm: number;
  yCm: number;
  vyMs: number;
  phase: LiftPhase;
  relConcentricSec: number;
}

export function extractActivePath(lift: TrajectoryContainer): NormalizedPathPoint[] {
  const { trajectory, metrics } = lift;
  const active = trajectory.filter(
    (f) => f.t >= metrics.liftWindowStartSec && f.t <= metrics.liftWindowEndSec,
  );
  const pts = active.length > 1 ? active : trajectory;
  if (pts.length === 0) return [];

  const startX = pts[0].xCm;
  return pts.map((pt) => ({
    xCm: pt.xCm - startX,
    yCm: pt.yCm,
    vyMs: pt.vyMs,
    phase: pt.phase,
    relConcentricSec: pt.t - metrics.concentricStartSec,
  }));
}
