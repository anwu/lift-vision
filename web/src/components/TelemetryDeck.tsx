import { useEffect, useMemo, useState } from "react";
import { GitCompare, Trash2, X } from "lucide-react";
import type {
  LiftAnalysis,
  LiftSummary,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import {
  VELOCITY_HEX,
  concentricBandColor,
  distanceUnitLabel,
  formatCalibrationMethod,
  formatDistance,
  formatDistanceValue,
  formatNumeric,
  formatSec,
  formatVelocity,
  formatVelocityWithUnit,
  velocityColor,
} from "../utils/format";
import { extractActivePath } from "../utils/kinematics";
import { VelocityChart } from "./VelocityChart";

interface TelemetryDeckProps {
  lift: LiftAnalysis;
  lifts: LiftSummary[];
  activeAngleLabel?: string | null;
  compareLift: LiftAnalysis | null;
  compareOpen: boolean;
  currentTime: number;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  isDeleting: boolean;
  onSeek: (t: number) => void;
  onToggleCompare: () => void;
  onSelectCompare: (id: string | null) => void;
  onDeleteLift: (id: string) => Promise<void>;
}

const PATH_W = 308;
const PATH_H = 164;
const PATH_PAD = 18;

export function TelemetryDeck({
  lift,
  lifts,
  activeAngleLabel,
  compareLift,
  compareOpen,
  currentTime,
  unitSystem,
  velocityUnit,
  isDeleting,
  onSeek,
  onToggleCompare,
  onSelectCompare,
  onDeleteLift,
}: TelemetryDeckProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  useEffect(() => {
    setConfirmingDelete(false);
  }, [lift.id]);

  const { metrics: m, calibration: c } = lift;
  const mcvColor = concentricBandColor(m.meanConcentricVelMs);
  const peakColor = concentricBandColor(m.peakConcentricVelMs);
  const stickColor = concentricBandColor(m.minConcentricVelMs);
  const distUnit = distanceUnitLabel(unitSystem);

  const otherLifts = useMemo(
    () => lifts.filter((item) => item.id !== lift.id),
    [lifts, lift.id],
  );

  const comparePlot = useMemo(() => {
    if (!compareLift) return null;
    const primaryPts = extractActivePath(lift);
    const comparePts = extractActivePath(compareLift);
    if (primaryPts.length < 2 && comparePts.length < 2) return null;

    let minX = -6;
    let maxX = 6;
    let minY = 0;
    let maxY = Math.max(25, m.romCm, compareLift.metrics.romCm);

    for (const p of primaryPts) {
      if (p.xCm < minX) minX = p.xCm;
      if (p.xCm > maxX) maxX = p.xCm;
      if (p.yCm < minY) minY = p.yCm;
      if (p.yCm > maxY) maxY = p.yCm;
    }
    for (const p of comparePts) {
      if (p.xCm < minX) minX = p.xCm;
      if (p.xCm > maxX) maxX = p.xCm;
      if (p.yCm < minY) minY = p.yCm;
      if (p.yCm > maxY) maxY = p.yCm;
    }

    const spanX = Math.max(12, maxX - minX + 4);
    const spanY = Math.max(20, maxY - minY + 4);
    const innerW = PATH_W - PATH_PAD * 2;
    const innerH = PATH_H - PATH_PAD * 2;
    const scale = Math.min(innerW / spanX, innerH / spanY);

    const midX = (minX + maxX) / 2;
    const toSvgX = (xCm: number) => PATH_W / 2 + (xCm - midX) * scale;
    const toSvgY = (yCm: number) =>
      PATH_H - PATH_PAD - (yCm - minY) * scale;

    const primarySegments = [];
    for (let i = 1; i < primaryPts.length; i += 1) {
      const a = primaryPts[i - 1];
      const b = primaryPts[i];
      primarySegments.push({
        x1: toSvgX(a.xCm),
        y1: toSvgY(a.yCm),
        x2: toSvgX(b.xCm),
        y2: toSvgY(b.yCm),
        color: velocityColor(b.vyMs, b.phase),
      });
    }

    const compareD = comparePts
      .map(
        (p, idx) =>
          `${idx === 0 ? "M" : "L"} ${toSvgX(p.xCm).toFixed(1)} ${toSvgY(p.yCm).toFixed(1)}`,
      )
      .join(" ");

    return {
      plumbX: toSvgX(0),
      baseY: toSvgY(0),
      left5X: toSvgX(-5),
      right5X: toSvgX(5),
      primarySegments,
      compareD,
      startX: toSvgX(0),
      startY: toSvgY(primaryPts[0]?.yCm ?? 0),
    };
  }, [lift, compareLift, m.romCm]);

  const deltas = useMemo(() => {
    if (!compareLift) return null;
    const b = compareLift.metrics;
    return {
      mcv: m.meanConcentricVelMs - b.meanConcentricVelMs,
      peak: m.peakConcentricVelMs - b.peakConcentricVelMs,
      stick: m.minConcentricVelMs - b.minConcentricVelMs,
      drift: m.maxHorizDriftCm - b.maxHorizDriftCm,
      dur: m.concentricDurationSec - b.concentricDurationSec,
      rom: m.romCm - b.romCm,
    };
  }, [m, compareLift]);

  return (
    <aside
      aria-label="Kinematics telemetry deck"
      className="w-full lg:w-[340px] shrink-0 bg-[#111113] border-t lg:border-t-0 lg:border-l border-white/[0.08] lg:h-full lg:overflow-y-auto flex flex-col"
    >
      {/* Headline Metric Strip (3-column hairline strip, zero card boxes) */}
      <div className="grid grid-cols-3 divide-x divide-white/[0.08] border-b border-white/[0.08] shrink-0">
        <div className="px-2.5 sm:px-3.5 py-2.5 sm:py-3">
          <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-zinc-500 truncate">
            <span className="sm:hidden">Mean Vel</span>
            <span className="hidden sm:inline">Mean Concentric</span>
          </div>
          <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
            <span
              className="text-[17px] sm:text-[20px] font-semibold tracking-tight leading-none"
              style={{ color: mcvColor }}
            >
              {formatVelocity(m.meanConcentricVelMs, velocityUnit)}
            </span>
            <span className="text-[10px] sm:text-[11px] text-zinc-500">{velocityUnit}</span>
          </div>
        </div>

        <div className="px-2.5 sm:px-3.5 py-2.5 sm:py-3">
          <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-zinc-500 truncate">
            <span className="sm:hidden">Concentric</span>
            <span className="hidden sm:inline">Concentric Time</span>
          </div>
          <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
            <span className="text-[17px] sm:text-[20px] font-semibold tracking-tight leading-none text-zinc-100">
              {m.concentricDurationSec.toFixed(2)}
            </span>
            <span className="text-[10px] sm:text-[11px] text-zinc-500">s</span>
          </div>
        </div>

        <div className="px-2.5 sm:px-3.5 py-2.5 sm:py-3">
          <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-zinc-500 truncate">
            Max Drift
          </div>
          <div className="mt-1 flex items-baseline gap-1 font-mono tabular-nums">
            <span className="text-[17px] sm:text-[20px] font-semibold tracking-tight leading-none text-zinc-100">
              {formatDistanceValue(m.maxHorizDriftCm, unitSystem)}
            </span>
            <span className="text-[10px] sm:text-[11px] text-zinc-500">{distUnit}</span>
          </div>
        </div>
      </div>

      {/* Interactive Velocity & Height SVG Waveform */}
      <VelocityChart
        lift={lift}
        compareLift={compareLift}
        currentTime={currentTime}
        unitSystem={unitSystem}
        velocityUnit={velocityUnit}
        onSeek={onSeek}
      />

      {/* Dense Hairline Kinematics Table */}
      <section aria-label="Kinematics metrics" className="border-b border-white/[0.08]">
        <div className="px-4 py-2 border-b border-white/[0.06] flex items-center justify-between">
          <span className="text-[11px] font-medium uppercase tracking-[0.06em] text-zinc-400">
            Kinematics
          </span>
          <span className="text-[10px] font-mono tabular-nums text-zinc-500">
            {activeAngleLabel ? `${activeAngleLabel} · ` : ""}
            {m.liftWindowStartSec.toFixed(2)}–{m.liftWindowEndSec.toFixed(2)} s
          </span>
        </div>

        <dl className="divide-y divide-white/[0.06] text-[12px]">
          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">Peak Concentric</dt>
            <dd
              className="font-mono tabular-nums font-medium"
              style={{ color: peakColor }}
            >
              {formatVelocityWithUnit(m.peakConcentricVelMs, velocityUnit)}
            </dd>
          </div>

          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">Sticking-Point Vel</dt>
            <dd className="font-mono tabular-nums text-right">
              <span className="font-medium" style={{ color: stickColor }}>
                {formatVelocityWithUnit(m.minConcentricVelMs, velocityUnit)}
              </span>
              <span className="text-zinc-500 text-[11px] ml-1.5">
                @ {Math.round(m.stickingPointPctRom)}% ROM
              </span>
            </dd>
          </div>

          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">Mean Eccentric</dt>
            <dd className="font-mono tabular-nums text-zinc-300">
              {formatVelocityWithUnit(m.meanEccentricVelMs, velocityUnit)}
            </dd>
          </div>

          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">ROM</dt>
            <dd className="font-mono tabular-nums text-zinc-100">
              {formatDistance(m.romCm, unitSystem)}
            </dd>
          </div>

          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">Scale Calibration</dt>
            <dd className="font-mono tabular-nums text-right text-zinc-200">
              <span>{Math.round(c.pxPerMeter)} px/m</span>
              <span className="text-zinc-500 text-[11px] ml-1.5 font-sans">
                {formatCalibrationMethod(c.method)}
              </span>
            </dd>
          </div>

          <div className="px-4 py-2 flex items-center justify-between">
            <dt className="text-zinc-400">Camera FPS</dt>
            <dd className="font-mono tabular-nums text-right text-zinc-200">
              <span>{Math.round(c.fps)} fps</span>
              <span className="text-zinc-500 text-[11px] ml-1.5">
                {c.videoWidth}×{c.videoHeight}
              </span>
            </dd>
          </div>
        </dl>
      </section>

      {/* Compare Attempts Drawer / Section */}
      <section aria-label="Attempt comparison" className="border-b border-white/[0.08]">
        <div className="px-4 py-2.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onToggleCompare}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-zinc-300 hover:text-zinc-100 cursor-pointer"
          >
            <GitCompare className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
            <span>Compare</span>
            <kbd className="ml-1 px-1 py-0.5 rounded bg-[#09090B] border border-white/[0.08] text-[9px] font-mono text-zinc-500">
              c
            </kbd>
          </button>

          <div className="flex items-center gap-1.5 min-w-0">
            <select
              aria-label="Select comparison attempt"
              value={compareLift?.id ?? ""}
              onChange={(e) => onSelectCompare(e.target.value || null)}
              className="h-7 max-w-[165px] px-2 rounded bg-[#09090B] border border-white/[0.10] text-[11px] font-mono tabular-nums text-zinc-200 focus:outline-none focus:border-zinc-500 cursor-pointer"
            >
              <option value="">Select attempt...</option>
              {otherLifts.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label} (
                  {formatVelocityWithUnit(item.metrics.meanConcentricVelMs, velocityUnit)})
                </option>
              ))}
            </select>
            {compareLift && (
              <button
                type="button"
                onClick={() => onSelectCompare(null)}
                aria-label="Clear comparison"
                className="w-6 h-6 inline-flex items-center justify-center rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] cursor-pointer"
              >
                <X className="w-3 h-3" strokeWidth={1.6} />
              </button>
            )}
          </div>
        </div>

        {(compareOpen || compareLift) && (
          <div className="border-t border-white/[0.06]">
            {compareLift && comparePlot && deltas ? (
              <div>
                {/* Normalized 2D Bar-Path Comparison Plot */}
                <div className="px-4 pt-2.5 pb-2 border-b border-white/[0.06]">
                  <div className="flex items-center justify-between text-[10px] mb-1.5">
                    <span className="text-zinc-400">
                      Normalized 2D Bar Path ({distUnit})
                    </span>
                    <div className="flex items-center gap-2.5 font-mono">
                      <span className="text-zinc-200">{lift.label}</span>
                      <span className="text-[#38BDF8]">{compareLift.label}</span>
                    </div>
                  </div>
                  <svg
                    viewBox={`0 0 ${PATH_W} ${PATH_H}`}
                    className="w-full h-auto block bg-[#09090B] border border-white/[0.06] rounded-sm"
                  >
                    <line
                      x1={comparePlot.plumbX}
                      y1={8}
                      x2={comparePlot.plumbX}
                      y2={PATH_H - 8}
                      stroke="rgba(255, 255, 255, 0.16)"
                      strokeDasharray="3 3"
                      strokeWidth={1}
                    />
                    <line
                      x1={comparePlot.left5X}
                      y1={comparePlot.baseY - 4}
                      x2={comparePlot.left5X}
                      y2={comparePlot.baseY + 4}
                      stroke="rgba(255, 255, 255, 0.14)"
                      strokeWidth={1}
                    />
                    <line
                      x1={comparePlot.right5X}
                      y1={comparePlot.baseY - 4}
                      x2={comparePlot.right5X}
                      y2={comparePlot.baseY + 4}
                      stroke="rgba(255, 255, 255, 0.14)"
                      strokeWidth={1}
                    />
                    <line
                      x1={comparePlot.left5X}
                      y1={comparePlot.baseY}
                      x2={comparePlot.right5X}
                      y2={comparePlot.baseY}
                      stroke="rgba(255, 255, 255, 0.10)"
                      strokeWidth={1}
                    />

                    {comparePlot.compareD && (
                      <path
                        d={comparePlot.compareD}
                        fill="none"
                        stroke={VELOCITY_HEX.compare}
                        strokeWidth={1.6}
                        strokeDasharray="4 2"
                        opacity={0.85}
                      />
                    )}

                    {comparePlot.primarySegments.map((seg, i) => (
                      <line
                        key={i}
                        x1={seg.x1}
                        y1={seg.y1}
                        x2={seg.x2}
                        y2={seg.y2}
                        stroke={seg.color}
                        strokeWidth={2}
                        strokeLinecap="round"
                      />
                    ))}

                    <circle
                      cx={comparePlot.startX}
                      cy={comparePlot.startY}
                      r={2.5}
                      fill="#F4F4F5"
                    />
                    <text
                      x={comparePlot.plumbX + 4}
                      y={16}
                      fill="#71717A"
                      fontSize="8"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {`0 ${distUnit}`}
                    </text>
                  </svg>
                </div>

                {/* Numeric Deltas */}
                <dl className="divide-y divide-white/[0.06] text-[11px] font-mono tabular-nums">
                  <div className="px-4 py-1.5 flex items-center justify-between">
                    <dt className="font-sans text-zinc-400">Delta MCV</dt>
                    <dd
                      style={{
                        color:
                          deltas.mcv >= 0.02
                            ? VELOCITY_HEX.fast
                            : deltas.mcv <= -0.02
                              ? VELOCITY_HEX.grind
                              : "#D4D4D8",
                      }}
                    >
                      {formatVelocityWithUnit(deltas.mcv, velocityUnit, 2, true)}
                    </dd>
                  </div>
                  <div className="px-4 py-1.5 flex items-center justify-between">
                    <dt className="font-sans text-zinc-400">Delta Peak Vel</dt>
                    <dd className="text-zinc-200">
                      {formatVelocityWithUnit(deltas.peak, velocityUnit, 2, true)}
                    </dd>
                  </div>
                  <div className="px-4 py-1.5 flex items-center justify-between">
                    <dt className="font-sans text-zinc-400">Delta Drift</dt>
                    <dd
                      style={{
                        color:
                          deltas.drift <= -0.5
                            ? VELOCITY_HEX.fast
                            : deltas.drift >= 0.5
                              ? VELOCITY_HEX.moderate
                              : "#D4D4D8",
                      }}
                    >
                      {formatDistance(deltas.drift, unitSystem, 1, true)}
                    </dd>
                  </div>
                  <div className="px-4 py-1.5 flex items-center justify-between">
                    <dt className="font-sans text-zinc-400">Delta Duration</dt>
                    <dd className="text-zinc-200">
                      {formatNumeric(deltas.dur, 2, true)} s
                    </dd>
                  </div>
                  <div className="px-4 py-1.5 flex items-center justify-between">
                    <dt className="font-sans text-zinc-400">Delta ROM</dt>
                    <dd className="text-zinc-200">
                      {formatDistance(deltas.rom, unitSystem, 1, true)}
                    </dd>
                  </div>
                </dl>
              </div>
            ) : (
              <div className="px-4 py-3 text-[11px] text-zinc-500">
                Choose another attempt above to overlay normalized 2D bar paths and velocity deltas.
              </div>
            )}
          </div>
        )}
      </section>

      {/* Notes Footer */}
      <section aria-label="Session notes" className="px-4 py-3 flex-1">
        <div className="text-[10px] font-medium uppercase tracking-[0.06em] text-zinc-500 mb-1">
          Notes
        </div>
        <p className="text-[12px] text-zinc-400 leading-relaxed">
          {lift.notes ? lift.notes : "No session notes recorded."}
        </p>
        <div className="mt-2 text-[10px] font-mono tabular-nums text-zinc-600">
          Concentric window {formatSec(m.concentricStartSec)} – {formatSec(m.concentricEndSec)}
        </div>
      </section>

      {/* Calm Inline Remove Lift Action */}
      <div className="px-4 py-2.5 border-t border-white/[0.08] shrink-0">
        {confirmingDelete ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-zinc-400 truncate">
              Remove {lift.label}?
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setConfirmingDelete(false)}
                className="h-6 px-2 rounded text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] disabled:opacity-40 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => void onDeleteLift(lift.id)}
                className="h-6 px-2.5 rounded text-[11px] font-medium bg-[#18181B] text-[#FCA5A5] border border-[#EF4444]/50 hover:bg-[#27272A] disabled:opacity-40 cursor-pointer"
              >
                {isDeleting ? "Removing..." : "Confirm remove"}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmingDelete(true)}
            className="inline-flex items-center gap-1.5 text-[11px] text-zinc-500 hover:text-zinc-200 cursor-pointer"
          >
            <Trash2 className="w-3 h-3" strokeWidth={1.5} />
            <span>Remove lift</span>
          </button>
        )}
      </div>
    </aside>
  );
}
