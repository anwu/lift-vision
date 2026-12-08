import { PanelLeftClose, Upload, X } from "lucide-react";
import type {
  LiftSummary,
  RailViewMode,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import {
  concentricBandColor,
  formatLoad,
  formatRpe,
  formatVelocityWithUnit,
  liftTypeTitle,
  outcomeColor,
  outcomeLabel,
} from "../utils/format";
import {
  LIFT_GROUP_ORDER,
  groupLiftsBySession,
  orderLiftsByGroup,
} from "../utils/lifts";

interface AttemptRailProps {
  lifts: LiftSummary[];
  viewMode: RailViewMode;
  activeId: string | null;
  compareId: string | null;
  backendHealthy: boolean | null;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  variant?: "sidebar" | "drawer";
  onChangeViewMode: (mode: RailViewMode) => void;
  onChangeUnitSystem: (unit: UnitSystem) => void;
  onChangeVelocityUnit: (unit: VelocityUnit) => void;
  onSelect: (id: string) => void;
  onOpenUpload: () => void;
  onCollapse: () => void;
}

const VIEW_MODES: ReadonlyArray<{ value: RailViewMode; label: string }> = [
  { value: "lift", label: "By Lift" },
  { value: "session", label: "By Session" },
];

const UNIT_SYSTEM_OPTIONS: ReadonlyArray<{ value: UnitSystem; label: string }> = [
  { value: "metric", label: "kg" },
  { value: "imperial", label: "lb" },
];

const VELOCITY_UNIT_OPTIONS: ReadonlyArray<VelocityUnit> = ["m/s", "ft/s"];

export function AttemptRail({
  lifts,
  viewMode,
  activeId,
  compareId,
  backendHealthy,
  unitSystem,
  velocityUnit,
  variant = "sidebar",
  onChangeViewMode,
  onChangeUnitSystem,
  onChangeVelocityUnit,
  onSelect,
  onOpenUpload,
  onCollapse,
}: AttemptRailProps) {
  const isDrawer = variant === "drawer";
  let globalIdx = 0;

  const liftGrouped = orderLiftsByGroup(lifts);
  const sessionGroups = groupLiftsBySession(lifts);

  const renderAttemptRow = (lift: LiftSummary, subtitle: string) => {
    globalIdx += 1;
    const shortcutDigit = globalIdx <= 9 ? globalIdx : null;
    const isActive = lift.id === activeId;
    const isCompared = lift.id === compareId;
    const mcvColor = concentricBandColor(lift.metrics.meanConcentricVelMs);
    const angleCount = lift.angleCount ?? 1;

    return (
      <button
        key={lift.id}
        type="button"
        onClick={() => onSelect(lift.id)}
        aria-current={isActive ? "true" : undefined}
        className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 relative cursor-pointer ${
          isActive
            ? "bg-[#18181B] text-zinc-100"
            : "bg-transparent text-zinc-300 hover:bg-[#18181B]/60"
        }`}
      >
        {isActive && (
          <span
            aria-hidden="true"
            className="absolute left-0 top-0 bottom-0 w-[2px] bg-zinc-100"
          />
        )}
        <div className="min-w-0 flex items-center gap-2">
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            title={outcomeLabel(lift.outcome)}
            style={{ backgroundColor: outcomeColor(lift.outcome) }}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[12px] font-medium truncate">
                {lift.label}
              </span>
              {angleCount > 1 && (
                <span
                  className="text-[9px] font-mono tabular-nums px-1 py-0 rounded bg-[#09090B] border border-white/[0.10] text-zinc-400 shrink-0"
                  title={`${angleCount} synchronized camera angles`}
                >
                  {angleCount} cam
                </span>
              )}
              {isCompared && (
                <span
                  className="text-[10px] font-mono px-1 rounded border border-white/[0.14] text-[#38BDF8] shrink-0"
                  title="Active comparison overlay"
                >
                  CMP
                </span>
              )}
            </div>
            <div className="text-[10px] text-zinc-500 tabular-nums truncate">
              {subtitle}
            </div>
          </div>
        </div>

        <div className="shrink-0 text-right tabular-nums font-mono">
          <div className="text-[11px] text-zinc-200 leading-tight">
            {formatLoad(lift.loadKg, unitSystem)}
          </div>
          <div
            className="text-[11px] leading-tight"
            style={{ color: mcvColor }}
          >
            {formatVelocityWithUnit(lift.metrics.meanConcentricVelMs, velocityUnit)}
          </div>
        </div>

        {shortcutDigit !== null && (
          <span aria-hidden="true" className="sr-only">
            {shortcutDigit}
          </span>
        )}
      </button>
    );
  };

  return (
    <aside
      aria-label="Attempt list"
      className={
        isDrawer
          ? "w-[min(86vw,312px)] max-w-full h-full bg-[#111113] border-r border-white/[0.10] flex flex-col shadow-2xl"
          : "hidden lg:flex w-[248px] shrink-0 bg-[#111113] border-r border-white/[0.08] flex-col h-full"
      }
    >
      <div className="h-11 px-3 border-b border-white/[0.08] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            title={
              backendHealthy === true
                ? "Tracker service online"
                : backendHealthy === false
                  ? "Tracker service offline"
                  : "Checking tracker service"
            }
            style={{
              backgroundColor:
                backendHealthy === true
                  ? "#22C55E"
                  : backendHealthy === false
                    ? "#EF4444"
                    : "#71717A",
            }}
          />
          <h1 className="text-[13px] font-semibold tracking-tight text-zinc-100 truncate">
            Lift Vision
          </h1>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onOpenUpload}
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded text-[11px] font-medium bg-zinc-900 hover:bg-zinc-800 active:scale-[0.98] text-zinc-200 border border-white/[0.08] transition-colors duration-100 cursor-pointer"
          >
            <Upload className="w-3 h-3" strokeWidth={1.6} />
            <span>Upload clip</span>
          </button>
          {isDrawer ? (
            <button
              type="button"
              onClick={onCollapse}
              title="Close attempt list"
              aria-label="Close attempt list"
              className="inline-flex items-center justify-center w-7 h-7 rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] transition-colors duration-100 cursor-pointer"
            >
              <X className="w-4 h-4" strokeWidth={1.5} />
            </button>
          ) : (
            <button
              type="button"
              onClick={onCollapse}
              title="Collapse attempt rail"
              aria-label="Collapse attempt rail"
              className="hidden lg:inline-flex items-center justify-center w-6 h-6 rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] transition-colors duration-100 cursor-pointer"
            >
              <PanelLeftClose className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      {/* Concentric Segmented View Mode Toggle (0ms transition, monochrome) */}
      <div className="px-3 py-2 border-b border-white/[0.08] shrink-0">
        <div
          role="group"
          aria-label="Attempt organization view"
          className="grid grid-cols-2 bg-[#18181B] p-0.5 rounded-lg border border-white/[0.08]"
        >
          {VIEW_MODES.map((opt) => {
            const active = viewMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeViewMode(opt.value)}
                className={`h-6 rounded-md text-[11px] font-medium cursor-pointer ${
                  active
                    ? "bg-[#27272A] text-zinc-100"
                    : "bg-transparent text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {lifts.length === 0 ? (
          <div className="px-3 py-6 text-xs text-zinc-500">
            No analyzed lifts yet. Upload a clip to compute bar-path velocity.
          </div>
        ) : viewMode === "lift" ? (
          LIFT_GROUP_ORDER.map((group) => {
            const items = liftGrouped.filter((l) => l.liftType === group);
            if (items.length === 0) return null;

            return (
              <section key={group} aria-label={liftTypeTitle(group)}>
                <div className="px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.08em] text-zinc-500 bg-[#09090B]/70 border-y border-white/[0.06] first:border-t-0 flex items-center justify-between">
                  <span>{liftTypeTitle(group)}</span>
                  <span className="tabular-nums text-zinc-600">{items.length}</span>
                </div>
                <div className="divide-y divide-white/[0.06]">
                  {items.map((lift) => renderAttemptRow(lift, lift.sessionDate))}
                </div>
              </section>
            );
          })
        ) : (
          sessionGroups.map((group) => (
            <section
              key={group.key}
              aria-label={`${group.sessionDate} ${group.displayName}`}
            >
              <div className="px-3 py-1.5 bg-[#09090B]/70 border-y border-white/[0.06] first:border-t-0 flex items-center justify-between gap-2">
                <div className="min-w-0 flex items-center gap-1.5">
                  <span className="text-[10px] font-mono tabular-nums text-zinc-400 shrink-0">
                    {group.sessionDate}
                  </span>
                  <span className="text-[10px] text-zinc-600 shrink-0">·</span>
                  <span className="text-[10px] font-medium text-zinc-300 truncate">
                    {group.displayName}
                  </span>
                </div>
                <span className="text-[10px] font-mono tabular-nums text-zinc-600 shrink-0">
                  {group.lifts.length}
                </span>
              </div>
              <div className="divide-y divide-white/[0.06]">
                {group.lifts.map((lift) => {
                  const parts = [liftTypeTitle(lift.liftType)];
                  if (lift.attemptNum !== undefined) {
                    parts.push(`#${lift.attemptNum}`);
                  }
                  if (lift.rpe !== null && lift.rpe !== undefined) {
                    parts.push(`RPE ${formatRpe(lift.rpe)}`);
                  }
                  return renderAttemptRow(lift, parts.join(" · "));
                })}
              </div>
            </section>
          ))
        )}
      </div>

      {/* Concentric Monochrome Unit Toggles + Keyboard Hint Footer */}
      <div className="border-t border-white/[0.08] shrink-0">
        <div className="px-3 py-2 flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-zinc-500">
            Units
          </span>
          <div className="flex items-center gap-1.5">
            <div
              role="group"
              aria-label="Weight and distance units"
              className="inline-flex items-center bg-[#18181B] p-0.5 rounded-md border border-white/[0.08]"
            >
              {UNIT_SYSTEM_OPTIONS.map((opt) => {
                const active = unitSystem === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChangeUnitSystem(opt.value)}
                    className={`h-5 px-2 rounded-[4px] text-[10px] font-mono tabular-nums font-medium cursor-pointer ${
                      active
                        ? "bg-[#27272A] text-zinc-100"
                        : "bg-transparent text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="Velocity units"
              className="inline-flex items-center bg-[#18181B] p-0.5 rounded-md border border-white/[0.08]"
            >
              {VELOCITY_UNIT_OPTIONS.map((opt) => {
                const active = velocityUnit === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChangeVelocityUnit(opt)}
                    className={`h-5 px-1.5 rounded-[4px] text-[10px] font-mono tabular-nums font-medium cursor-pointer ${
                      active
                        ? "bg-[#27272A] text-zinc-100"
                        : "bg-transparent text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {opt}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        <div className="hidden lg:flex px-3 py-1.5 border-t border-white/[0.06] text-[10px] text-zinc-500 items-center justify-between font-mono tabular-nums">
          <span>j/k nav · 1–9 jump</span>
          <span>Space play</span>
        </div>
      </div>
    </aside>
  );
}
