import { useCallback, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type {
  LiftAnalysis,
  TrajectoryFrame,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import {
  VELOCITY_HEX,
  convertDistance,
  distanceUnitLabel,
  formatDistance,
  formatVelocity,
  formatVelocityWithUnit,
  velocityColor,
} from "../utils/format";
import { findStickingPointFrame, interpolateFrameAtTime } from "../utils/kinematics";

interface VelocityChartProps {
  lift: LiftAnalysis;
  compareLift: LiftAnalysis | null;
  currentTime: number;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  onSeek: (t: number) => void;
}

const CHART_W = 316;
const CHART_H = 166;
const PAD_L = 34;
const PAD_R = 28;
const PAD_T = 12;
const PAD_B = 22;
const PLOT_W = CHART_W - PAD_L - PAD_R;
const PLOT_H = CHART_H - PAD_T - PAD_B;

export function VelocityChart({
  lift,
  compareLift,
  currentTime,
  unitSystem,
  velocityUnit,
  onSeek,
}: VelocityChartProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);

  const chartModel = useMemo(() => {
    const { trajectory, metrics } = lift;
    if (trajectory.length === 0) {
      return null;
    }

    const rawStart = Math.max(trajectory[0].t, metrics.liftWindowStartSec - 0.15);
    const rawEnd = Math.min(
      trajectory[trajectory.length - 1].t,
      metrics.liftWindowEndSec + 0.15,
    );
    const tMin = rawEnd > rawStart + 0.1 ? rawStart : trajectory[0].t;
    const tMax =
      rawEnd > rawStart + 0.1 ? rawEnd : trajectory[trajectory.length - 1].t;
    const tSpan = Math.max(0.2, tMax - tMin);

    const visibleFrames = trajectory.filter((f) => f.t >= tMin && f.t <= tMax);
    const pts: TrajectoryFrame[] =
      visibleFrames.length >= 2 ? visibleFrames : trajectory;

    let vMin = -0.35;
    let vMax = 0.85;
    let yMax = Math.max(20, metrics.romCm * 1.05);

    for (const pt of pts) {
      if (pt.vyMs < vMin) vMin = pt.vyMs;
      if (pt.vyMs > vMax) vMax = pt.vyMs;
      if (pt.yCm > yMax) yMax = pt.yCm;
    }

    if (compareLift) {
      for (const pt of compareLift.trajectory) {
        if (pt.vyMs < vMin) vMin = pt.vyMs;
        if (pt.vyMs > vMax) vMax = pt.vyMs;
      }
    }

    vMin = Math.floor((vMin - 0.08) * 10) / 10;
    vMax = Math.ceil((vMax + 0.08) * 10) / 10;
    const vSpan = Math.max(0.4, vMax - vMin);

    const toX = (t: number) => PAD_L + ((t - tMin) / tSpan) * PLOT_W;
    const toVY = (v: number) => PAD_T + (1 - (v - vMin) / vSpan) * PLOT_H;
    const toHY = (hCm: number) =>
      PAD_T + (1 - Math.min(1, Math.max(0, hCm / Math.max(1, yMax)))) * PLOT_H;

    const segments: Array<{
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
    }> = [];
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1];
      const b = pts[i];
      segments.push({
        x1: toX(a.t),
        y1: toVY(a.vyMs),
        x2: toX(b.t),
        y2: toVY(b.vyMs),
        color: velocityColor(b.vyMs, b.phase),
      });
    }

    const heightPath = pts
      .map((pt, idx) => `${idx === 0 ? "M" : "L"} ${toX(pt.t).toFixed(1)} ${toHY(pt.yCm).toFixed(1)}`)
      .join(" ");

    let comparePath: string | null = null;
    if (compareLift && compareLift.trajectory.length > 1) {
      const timeShift =
        metrics.concentricStartSec - compareLift.metrics.concentricStartSec;
      const cmpPts = compareLift.trajectory.filter((pt) => {
        const mappedT = pt.t + timeShift;
        return mappedT >= tMin && mappedT <= tMax;
      });
      if (cmpPts.length > 1) {
        comparePath = cmpPts
          .map(
            (pt, idx) =>
              `${idx === 0 ? "M" : "L"} ${toX(pt.t + timeShift).toFixed(1)} ${toVY(pt.vyMs).toFixed(1)}`,
          )
          .join(" ");
      }
    }

    const stickingFrame = findStickingPointFrame(lift);

    const eccX1 = Math.max(PAD_L, toX(metrics.liftWindowStartSec));
    const eccX2 = Math.min(PAD_L + PLOT_W, Math.max(eccX1, toX(metrics.concentricStartSec)));
    const conX1 = Math.max(PAD_L, toX(metrics.concentricStartSec));
    const conX2 = Math.min(PAD_L + PLOT_W, Math.max(conX1, toX(metrics.concentricEndSec)));

    return {
      tMin,
      tMax,
      tSpan,
      vMin,
      vMax,
      yMax,
      toX,
      toVY,
      segments,
      heightPath,
      comparePath,
      stickingFrame,
      eccRect: { x: eccX1, w: Math.max(0, eccX2 - eccX1) },
      conRect: { x: conX1, w: Math.max(0, conX2 - conX1) },
    };
  }, [lift, compareLift]);

  const seekFromPointer = useCallback(
    (clientX: number) => {
      if (!chartModel || !svgRef.current) return;
      const rect = svgRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((clientX - rect.left) / rect.width) * CHART_W;
      const ratio = Math.min(1, Math.max(0, (svgX - PAD_L) / PLOT_W));
      const targetT = chartModel.tMin + ratio * chartModel.tSpan;
      onSeek(targetT);
    },
    [chartModel, onSeek],
  );

  const handlePointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsScrubbing(true);
    seekFromPointer(e.clientX);
  };

  const handlePointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!isScrubbing) return;
    seekFromPointer(e.clientX);
  };

  const handlePointerUp = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsScrubbing(false);
  };

  const liveSample = useMemo(
    () => interpolateFrameAtTime(lift.trajectory, currentTime),
    [lift.trajectory, currentTime],
  );

  if (!chartModel) {
    return (
      <div className="px-4 py-4 border-b border-white/[0.08] text-xs text-zinc-500">
        No velocity samples available for this clip.
      </div>
    );
  }

  const clampedT = Math.min(
    chartModel.tMax,
    Math.max(chartModel.tMin, currentTime),
  );
  const playheadX = chartModel.toX(clampedT);
  const zeroY = chartModel.toVY(0);
  const fastY = chartModel.toVY(0.55);
  const modY = chartModel.toVY(0.3);
  const distUnit = distanceUnitLabel(unitSystem);

  return (
    <section aria-label="Velocity and height chart" className="px-4 py-3 border-b border-white/[0.08]">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-3 text-[11px]">
          <span className="font-medium text-zinc-300">Velocity &amp; Height</span>
          <span className="text-zinc-500 flex items-center gap-1">
            <span
              className="inline-block w-2.5 h-[1.5px] bg-zinc-500"
              aria-hidden="true"
            />
            <span>ROM</span>
          </span>
          {compareLift && (
            <span className="text-[#38BDF8] text-[10px] font-mono">
              vs {compareLift.label}
            </span>
          )}
        </div>
        {liveSample && (
          <div className="text-[11px] font-mono tabular-nums text-zinc-300">
            <span style={{ color: velocityColor(liveSample.vyMs, liveSample.phase) }}>
              {formatVelocityWithUnit(liveSample.vyMs, velocityUnit, 2, true)}
            </span>
            <span className="text-zinc-600 mx-1">·</span>
            <span className="text-zinc-400">
              {formatDistance(liveSample.yCm, unitSystem)}
            </span>
          </div>
        )}
      </div>

      <svg
        ref={svgRef}
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        role="slider"
        tabIndex={0}
        aria-label="Scrub lift timeline across velocity waveform"
        aria-valuemin={Number(chartModel.tMin.toFixed(2))}
        aria-valuemax={Number(chartModel.tMax.toFixed(2))}
        aria-valuenow={Number(clampedT.toFixed(2))}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            onSeek(Math.max(chartModel.tMin, currentTime - 1 / Math.max(1, lift.calibration.fps)));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            onSeek(Math.min(chartModel.tMax, currentTime + 1 / Math.max(1, lift.calibration.fps)));
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className="w-full h-auto block select-none cursor-crosshair touch-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-zinc-500 rounded-sm tabular-nums"
      >
        {/* Phase background bands */}
        {chartModel.eccRect.w > 0 && (
          <rect
            x={chartModel.eccRect.x}
            y={PAD_T}
            width={chartModel.eccRect.w}
            height={PLOT_H}
            fill="rgba(255, 255, 255, 0.025)"
          />
        )}
        {chartModel.conRect.w > 0 && (
          <rect
            x={chartModel.conRect.x}
            y={PAD_T}
            width={chartModel.conRect.w}
            height={PLOT_H}
            fill="rgba(255, 255, 255, 0.055)"
          />
        )}

        {/* Plot border hairlines */}
        <rect
          x={PAD_L}
          y={PAD_T}
          width={PLOT_W}
          height={PLOT_H}
          fill="none"
          stroke="rgba(255, 255, 255, 0.08)"
          strokeWidth={1}
        />

        {/* Velocity band reference lines */}
        {fastY >= PAD_T && fastY <= PAD_T + PLOT_H && (
          <g>
            <line
              x1={PAD_L}
              y1={fastY}
              x2={PAD_L + PLOT_W}
              y2={fastY}
              stroke="rgba(34, 197, 94, 0.25)"
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text
              x={PAD_L - 4}
              y={fastY + 3}
              textAnchor="end"
              fill="#71717A"
              fontSize="8.5"
              fontFamily="JetBrains Mono, monospace"
            >
              {formatVelocity(0.55, velocityUnit)}
            </text>
          </g>
        )}

        {modY >= PAD_T && modY <= PAD_T + PLOT_H && (
          <g>
            <line
              x1={PAD_L}
              y1={modY}
              x2={PAD_L + PLOT_W}
              y2={modY}
              stroke="rgba(245, 158, 11, 0.24)"
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text
              x={PAD_L - 4}
              y={modY + 3}
              textAnchor="end"
              fill="#71717A"
              fontSize="8.5"
              fontFamily="JetBrains Mono, monospace"
            >
              {formatVelocity(0.3, velocityUnit)}
            </text>
          </g>
        )}

        {zeroY >= PAD_T && zeroY <= PAD_T + PLOT_H && (
          <g>
            <line
              x1={PAD_L}
              y1={zeroY}
              x2={PAD_L + PLOT_W}
              y2={zeroY}
              stroke="rgba(255, 255, 255, 0.16)"
              strokeWidth={1}
            />
            <text
              x={PAD_L - 4}
              y={zeroY + 3}
              textAnchor="end"
              fill="#A1A1AA"
              fontSize="8.5"
              fontFamily="JetBrains Mono, monospace"
            >
              {formatVelocity(0, velocityUnit)}
            </text>
          </g>
        )}

        {/* Right axis ROM scale */}
        <text
          x={PAD_L + PLOT_W + 4}
          y={PAD_T + 7}
          textAnchor="start"
          fill="#71717A"
          fontSize="8"
          fontFamily="JetBrains Mono, monospace"
        >
          {Math.round(convertDistance(chartModel.yMax, unitSystem))}
        </text>
        <text
          x={PAD_L + PLOT_W + 4}
          y={PAD_T + PLOT_H}
          textAnchor="start"
          fill="#52525B"
          fontSize="8"
          fontFamily="JetBrains Mono, monospace"
        >
          {`0${distUnit}`}
        </text>

        {/* Height trace */}
        <path
          d={chartModel.heightPath}
          fill="none"
          stroke="rgba(161, 161, 170, 0.45)"
          strokeWidth={1.2}
          strokeDasharray="2.5 2"
        />

        {/* Comparison velocity curve (aligned at concentric onset) */}
        {chartModel.comparePath && (
          <path
            d={chartModel.comparePath}
            fill="none"
            stroke={VELOCITY_HEX.compare}
            strokeWidth={1.4}
            strokeDasharray="4 2"
            opacity={0.85}
          />
        )}

        {/* Primary velocity trace */}
        {chartModel.segments.map((seg, i) => (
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

        {/* Sticking-point reticle */}
        {chartModel.stickingFrame && (
          <g>
            <circle
              cx={chartModel.toX(chartModel.stickingFrame.t)}
              cy={chartModel.toVY(chartModel.stickingFrame.vyMs)}
              r={3.5}
              fill="#09090B"
              stroke={VELOCITY_HEX.grind}
              strokeWidth={1.6}
            />
            <text
              x={Math.min(
                PAD_L + PLOT_W - 26,
                chartModel.toX(chartModel.stickingFrame.t) + 6,
              )}
              y={Math.max(
                PAD_T + 10,
                chartModel.toVY(chartModel.stickingFrame.vyMs) - 5,
              )}
              fill="#FCA5A5"
              fontSize="8.5"
              fontFamily="JetBrains Mono, monospace"
            >
              SP {formatVelocity(lift.metrics.minConcentricVelMs, velocityUnit)}
            </text>
          </g>
        )}

        {/* Live Playhead */}
        <line
          x1={playheadX}
          y1={PAD_T}
          x2={playheadX}
          y2={PAD_T + PLOT_H}
          stroke="#F4F4F5"
          strokeWidth={1}
          opacity={0.85}
        />

        {/* Bottom time axis ticks */}
        <text
          x={PAD_L}
          y={CHART_H - 6}
          textAnchor="start"
          fill="#71717A"
          fontSize="8.5"
          fontFamily="JetBrains Mono, monospace"
        >
          {chartModel.tMin.toFixed(2)}s
        </text>
        <text
          x={PAD_L + PLOT_W / 2}
          y={CHART_H - 6}
          textAnchor="middle"
          fill="#52525B"
          fontSize="8"
          fontFamily="Inter, sans-serif"
        >
          {compareLift ? "Aligned at concentric onset" : "Click or drag to scrub"}
        </text>
        <text
          x={PAD_L + PLOT_W}
          y={CHART_H - 6}
          textAnchor="end"
          fill="#71717A"
          fontSize="8.5"
          fontFamily="JetBrains Mono, monospace"
        >
          {chartModel.tMax.toFixed(2)}s
        </text>
      </svg>
    </section>
  );
}
