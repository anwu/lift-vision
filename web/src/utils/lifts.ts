import type {
  CameraAngle,
  LiftAnalysis,
  LiftMetrics,
  LiftSummary,
  LiftType,
  RailViewMode,
} from "../types/lift";

export const LIFT_GROUP_ORDER: readonly LiftType[] = ["squat", "bench", "deadlift"];

export interface SessionGroup {
  key: string;
  sessionDate: string;
  sessionName: string;
  displayName: string;
  lifts: LiftSummary[];
}

function formatSessionDisplayName(sessionDate: string, sessionName: string): string {
  const trimmed = sessionName.trim();
  if (!trimmed) return "Session";
  const dateSuffix = ` (${sessionDate})`;
  if (sessionDate && trimmed.endsWith(dateSuffix)) {
    const stripped = trimmed.slice(0, -dateSuffix.length).trim();
    return stripped || trimmed;
  }
  return trimmed;
}

export function orderLiftsByGroup(lifts: LiftSummary[]): LiftSummary[] {
  const ordered: LiftSummary[] = [];
  for (const group of LIFT_GROUP_ORDER) {
    for (const item of lifts) {
      if (item.liftType === group) {
        ordered.push(item);
      }
    }
  }
  return ordered;
}

export function groupLiftsBySession(lifts: LiftSummary[]): SessionGroup[] {
  const map = new Map<string, SessionGroup>();

  for (const lift of lifts) {
    const rawName = lift.sessionName || "";
    const key = `${lift.sessionDate}\u0000${rawName}`;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        sessionDate: lift.sessionDate,
        sessionName: rawName,
        displayName: formatSessionDisplayName(lift.sessionDate, rawName),
        lifts: [],
      };
      map.set(key, group);
    }
    group.lifts.push(lift);
  }

  const groups = Array.from(map.values());
  groups.sort((a, b) => {
    const dateCmp = b.sessionDate.localeCompare(a.sessionDate);
    if (dateCmp !== 0) return dateCmp;
    return a.displayName.localeCompare(b.displayName);
  });

  for (const group of groups) {
    group.lifts.sort((a, b) => {
      const typeCmp =
        LIFT_GROUP_ORDER.indexOf(a.liftType) - LIFT_GROUP_ORDER.indexOf(b.liftType);
      if (typeCmp !== 0) return typeCmp;

      const attA = a.attemptNum ?? Number.MAX_SAFE_INTEGER;
      const attB = b.attemptNum ?? Number.MAX_SAFE_INTEGER;
      if (attA !== attB) return attA - attB;

      return a.label.localeCompare(b.label, undefined, { numeric: true });
    });
  }

  return groups;
}

export function getDisplayedLifts(
  lifts: LiftSummary[],
  viewMode: RailViewMode,
): LiftSummary[] {
  if (viewMode === "session") {
    return groupLiftsBySession(lifts).flatMap((g) => g.lifts);
  }
  return orderLiftsByGroup(lifts);
}

export function resolveLiftAngles(lift: LiftAnalysis): CameraAngle[] {
  if (lift.angles && lift.angles.length > 0) {
    return lift.angles;
  }
  return [
    {
      angleId: lift.activeAngleId ?? "primary",
      angleLabel: "Primary",
      videoUrl: lift.videoUrl,
      calibration: lift.calibration,
      trajectory: lift.trajectory,
      metrics: lift.metrics,
    },
  ];
}

export function resolveActiveAngle(
  lift: LiftAnalysis,
  selectedAngleId: string | null,
): CameraAngle {
  const angles = resolveLiftAngles(lift);
  if (selectedAngleId) {
    const matched = angles.find((a) => a.angleId === selectedAngleId);
    if (matched) return matched;
  }
  if (lift.activeAngleId) {
    const defaultAngle = angles.find((a) => a.angleId === lift.activeAngleId);
    if (defaultAngle) return defaultAngle;
  }
  return angles[0];
}

export function applyAngleToLift(
  lift: LiftAnalysis,
  angle: CameraAngle,
): LiftAnalysis {
  return {
    ...lift,
    videoUrl: angle.videoUrl,
    calibration: angle.calibration,
    trajectory: angle.trajectory,
    metrics: angle.metrics,
    activeAngleId: angle.angleId,
  };
}

export function computeAlignedAngleTime(
  sourceTime: number,
  sourceMetrics: LiftMetrics,
  targetMetrics: LiftMetrics,
  targetMaxDuration?: number,
): number {
  const deltaFromConcentric = sourceTime - sourceMetrics.concentricStartSec;
  const raw = targetMetrics.concentricStartSec + deltaFromConcentric;
  const clampedLow = Math.max(0, raw);
  if (
    targetMaxDuration !== undefined &&
    Number.isFinite(targetMaxDuration) &&
    targetMaxDuration > 0
  ) {
    return Math.min(targetMaxDuration, clampedLow);
  }
  return clampedLow;
}
