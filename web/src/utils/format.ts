import type {
  AttemptOutcome,
  CalibrationMeta,
  LiftPhase,
  LiftType,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";

export const UNICODE_MINUS = "\u2212";
export const LB_PER_KG = 2.20462262;
export const CM_PER_INCH = 2.54;
export const FT_PER_METER = 3.28084;
export const MM_PER_INCH = 25.4;

export const VELOCITY_HEX = {
  fast: "#22C55E",
  moderate: "#F59E0B",
  grind: "#EF4444",
  eccentric: "#D4D4D8",
  neutral: "#71717A",
  compare: "#38BDF8",
} as const;

export function kgToLb(kg: number): number {
  return Math.round(kg * LB_PER_KG * 2) / 2;
}

export function lbToKg(lb: number): number {
  return Math.round((lb / LB_PER_KG) * 100) / 100;
}

export function cmToIn(cm: number): number {
  return cm / CM_PER_INCH;
}

export function msToFtS(vyMs: number): number {
  return vyMs * FT_PER_METER;
}

export function weightUnitLabel(unitSystem: UnitSystem): string {
  return unitSystem === "imperial" ? "lb" : "kg";
}

export function distanceUnitLabel(unitSystem: UnitSystem): string {
  return unitSystem === "imperial" ? "in" : "cm";
}

export function formatNumeric(value: number, decimals = 2, signed = false): string {
  if (!Number.isFinite(value)) return "—";
  const rounded = Number(value.toFixed(decimals));
  if (Object.is(rounded, -0) || Math.abs(rounded) < 1e-9) {
    const zeroStr = (0).toFixed(decimals);
    return signed ? `+${zeroStr}` : zeroStr;
  }
  const absStr = Math.abs(rounded).toFixed(decimals);
  if (rounded < 0) return `${UNICODE_MINUS}${absStr}`;
  return signed ? `+${absStr}` : absStr;
}

export function convertVelocity(
  vyMs: number,
  velocityUnit: VelocityUnit = "m/s",
): number {
  if (!Number.isFinite(vyMs)) return vyMs;
  return velocityUnit === "ft/s" ? msToFtS(vyMs) : vyMs;
}

export function formatVelocity(
  vyMs: number,
  velocityUnit: VelocityUnit = "m/s",
  decimals = 2,
  signed = false,
): string {
  return formatNumeric(convertVelocity(vyMs, velocityUnit), decimals, signed);
}

export function formatVelocityWithUnit(
  vyMs: number,
  velocityUnit: VelocityUnit = "m/s",
  decimals = 2,
  signed = false,
): string {
  const value = formatVelocity(vyMs, velocityUnit, decimals, signed);
  if (value === "—") return "—";
  return `${value} ${velocityUnit}`;
}

export function convertDistance(
  cm: number,
  unitSystem: UnitSystem = "metric",
): number {
  if (!Number.isFinite(cm)) return cm;
  return unitSystem === "imperial" ? cmToIn(cm) : cm;
}

export function formatDistanceValue(
  cm: number,
  unitSystem: UnitSystem = "metric",
  decimals = 1,
  signed = false,
): string {
  return formatNumeric(convertDistance(cm, unitSystem), decimals, signed);
}

export function formatDistance(
  cm: number,
  unitSystem: UnitSystem = "metric",
  decimals = 1,
  signed = false,
): string {
  const value = formatDistanceValue(cm, unitSystem, decimals, signed);
  if (value === "—") return "—";
  return `${value} ${distanceUnitLabel(unitSystem)}`;
}

export function formatSec(sec: number, decimals = 2): string {
  if (!Number.isFinite(sec)) return "—";
  return `${Math.max(0, sec).toFixed(decimals)} s`;
}

export function formatWeightValue(
  loadKg: number | null | undefined,
  unitSystem: UnitSystem = "metric",
): string {
  if (loadKg === null || loadKg === undefined || !Number.isFinite(loadKg)) {
    return "—";
  }
  if (unitSystem === "imperial") {
    const lbs = kgToLb(loadKg);
    const decimals = Number.isInteger(lbs) ? 0 : 1;
    return lbs.toFixed(decimals);
  }
  const roundedKg = Math.round(loadKg * 10) / 10;
  const decimals = Number.isInteger(roundedKg) ? 0 : 1;
  return roundedKg.toFixed(decimals);
}

export function formatLoad(
  loadKg: number | null | undefined,
  unitSystem: UnitSystem = "metric",
): string {
  const value = formatWeightValue(loadKg, unitSystem);
  if (value === "—") return "—";
  return `${value} ${weightUnitLabel(unitSystem)}`;
}

export function formatPlateDiameter(
  plateDiameterMm: number,
  unitSystem: UnitSystem = "metric",
  compact = false,
): string {
  const mm =
    Number.isFinite(plateDiameterMm) && plateDiameterMm > 0
      ? plateDiameterMm
      : 450;
  const sep = compact ? "" : " ";
  if (unitSystem === "imperial") {
    return `${(mm / MM_PER_INCH).toFixed(1)}${sep}in`;
  }
  return `${Math.round(mm)}${sep}mm`;
}

export function formatRpe(rpe: number | null | undefined): string {
  if (rpe === null || rpe === undefined || !Number.isFinite(rpe)) {
    return "—";
  }
  return rpe.toFixed(1);
}

export function concentricBandColor(velMs: number): string {
  if (!Number.isFinite(velMs)) return VELOCITY_HEX.neutral;
  if (velMs >= 0.55) return VELOCITY_HEX.fast;
  if (velMs >= 0.3) return VELOCITY_HEX.moderate;
  return VELOCITY_HEX.grind;
}

export function velocityColor(vyMs: number, phase: LiftPhase): string {
  if (phase === "eccentric") return VELOCITY_HEX.eccentric;
  if (phase === "concentric") return concentricBandColor(vyMs);
  if (vyMs <= -0.05) return VELOCITY_HEX.eccentric;
  if (vyMs >= 0.05) return concentricBandColor(vyMs);
  return VELOCITY_HEX.neutral;
}

export function outcomeColor(outcome: AttemptOutcome): string {
  switch (outcome) {
    case "good":
      return VELOCITY_HEX.fast;
    case "miss":
      return VELOCITY_HEX.grind;
    case "training":
      return VELOCITY_HEX.neutral;
  }
}

export function outcomeLabel(outcome: AttemptOutcome): string {
  switch (outcome) {
    case "good":
      return "Good lift";
    case "miss":
      return "Missed attempt";
    case "training":
      return "Training set";
  }
}

export function liftTypeTitle(liftType: LiftType): string {
  switch (liftType) {
    case "squat":
      return "Squat";
    case "bench":
      return "Bench";
    case "deadlift":
      return "Deadlift";
  }
}

export function phaseLabel(phase: LiftPhase): string {
  switch (phase) {
    case "setup":
      return "Setup";
    case "eccentric":
      return "Eccentric";
    case "pause":
      return "Pause";
    case "concentric":
      return "Concentric";
    case "lockout":
      return "Lockout";
  }
}

export function formatCalibrationMethod(method: CalibrationMeta["method"]): string {
  return method === "auto_hough" ? "Auto Hough" : "Manual Seed";
}
