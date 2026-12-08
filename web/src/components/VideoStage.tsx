import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MutableRefObject, RefObject } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  GitCompare,
  PanelLeftOpen,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  SkipBack,
  SkipForward,
} from "lucide-react";
import type {
  CameraAngle,
  LiftAnalysis,
  OverlayFlags,
  PlaybackSpeed,
  RetrackRequest,
  StageViewMode,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import type { DraftCircle } from "../utils/canvasOverlay";
import {
  VELOCITY_HEX,
  formatLoad,
  formatPlateDiameter,
  formatRpe,
  outcomeColor,
  outcomeLabel,
  phaseLabel,
} from "../utils/format";
import { interpolateFrameAtTime } from "../utils/kinematics";
import { computeAlignedAngleTime, resolveLiftAngles } from "../utils/lifts";
import { AngleViewport } from "./AngleViewport";

interface VideoStageProps {
  lift: LiftAnalysis;
  activeAngle: CameraAngle;
  stageMode: StageViewMode;
  primaryVideoRef: RefObject<HTMLVideoElement | null>;
  secondaryVideoRef: RefObject<HTMLVideoElement | null>;
  pendingSeekRef: MutableRefObject<number | null>;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  speed: PlaybackSpeed;
  loopWindow: boolean;
  overlays: OverlayFlags;
  isCalibrating: boolean;
  isRetracking: boolean;
  railCollapsed: boolean;
  liftCount: number;
  compareActive: boolean;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  defaultPlateDiameterMm: number;
  onExpandRail: () => void;
  onOpenMobileDrawer: () => void;
  onStepLift: (delta: -1 | 1) => void;
  onSelectSingleAngle: (angleId: string) => void;
  onSelectDualPrimary: (angleId: string) => void;
  onToggleDual: () => void;
  onTogglePlay: () => void;
  onStepFrame: (deltaFrames: number) => void;
  onSeek: (t: number) => void;
  onSetSpeed: (speed: PlaybackSpeed) => void;
  onToggleLoopWindow: () => void;
  onToggleOverlay: (key: keyof OverlayFlags) => void;
  onToggleCalibrate: () => void;
  onToggleCompare: () => void;
  onConfirmRetrack: (req: RetrackRequest) => Promise<void>;
  onTimeSync: (t: number) => void;
  onDurationSync: (d: number) => void;
  onPlayingSync: (playing: boolean) => void;
}

const SPEEDS: PlaybackSpeed[] = [0.25, 0.5, 1];

export function VideoStage({
  lift,
  activeAngle,
  stageMode,
  primaryVideoRef,
  secondaryVideoRef,
  pendingSeekRef,
  isPlaying,
  currentTime,
  duration,
  speed,
  loopWindow,
  overlays,
  isCalibrating,
  isRetracking,
  railCollapsed,
  liftCount,
  compareActive,
  unitSystem,
  velocityUnit,
  defaultPlateDiameterMm,
  onExpandRail,
  onOpenMobileDrawer,
  onStepLift,
  onSelectSingleAngle,
  onSelectDualPrimary,
  onToggleDual,
  onTogglePlay,
  onStepFrame,
  onSeek,
  onSetSpeed,
  onToggleLoopWindow,
  onToggleOverlay,
  onToggleCalibrate,
  onToggleCompare,
  onConfirmRetrack,
  onTimeSync,
  onDurationSync,
  onPlayingSync,
}: VideoStageProps) {
  const videoMapRef = useRef<Map<string, HTMLVideoElement>>(new Map());
  const painterMapRef = useRef<Map<string, (timeSec: number) => void>>(new Map());
  const lastReactSyncRef = useRef<number>(0);

  const [angleDurations, setAngleDurations] = useState<Record<string, number>>({});
  const [draftCircle, setDraftCircle] = useState<DraftCircle | null>(null);

  const angles = useMemo(() => resolveLiftAngles(lift), [lift]);
  const hasMultiAngles = angles.length > 1;
  const isDual = hasMultiAngles && stageMode === "dual";

  const dualPair = useMemo<[CameraAngle, CameraAngle] | null>(() => {
    if (!isDual || angles.length < 2) return null;
    const firstTwo = angles.slice(0, 2);
    if (firstTwo.some((a) => a.angleId === activeAngle.angleId)) {
      return [firstTwo[0], firstTwo[1]];
    }
    return [activeAngle, angles[0]];
  }, [isDual, angles, activeAngle]);

  const secondaryAngle = useMemo(() => {
    if (!dualPair) return null;
    return dualPair[0].angleId === activeAngle.angleId
      ? dualPair[1]
      : dualPair[0];
  }, [dualPair, activeAngle.angleId]);

  const activeAngleIdRef = useRef(activeAngle.angleId);
  activeAngleIdRef.current = activeAngle.angleId;
  const secondaryAngleIdRef = useRef<string | null>(secondaryAngle?.angleId ?? null);
  secondaryAngleIdRef.current = isDual && secondaryAngle ? secondaryAngle.angleId : null;

  useEffect(() => {
    setAngleDurations({});
  }, [lift.id]);

  useEffect(() => {
    setDraftCircle(null);
  }, [lift.id, activeAngle.angleId]);

  useEffect(() => {
    if (!isCalibrating) {
      setDraftCircle(null);
    }
  }, [isCalibrating]);

  const handleVideoRef = useCallback(
    (angleId: string, el: HTMLVideoElement | null) => {
      if (el) {
        videoMapRef.current.set(angleId, el);
      } else {
        videoMapRef.current.delete(angleId);
      }
      if (angleId === activeAngleIdRef.current) {
        primaryVideoRef.current = el;
      }
      if (angleId === secondaryAngleIdRef.current) {
        secondaryVideoRef.current = el;
      }
    },
    [primaryVideoRef, secondaryVideoRef],
  );

  const handleRegisterPainter = useCallback(
    (angleId: string, fn: ((timeSec: number) => void) | null) => {
      if (fn) {
        painterMapRef.current.set(angleId, fn);
      } else {
        painterMapRef.current.delete(angleId);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    const pEl = videoMapRef.current.get(activeAngle.angleId) ?? null;
    const sEl =
      isDual && secondaryAngle
        ? (videoMapRef.current.get(secondaryAngle.angleId) ?? null)
        : null;
    primaryVideoRef.current = pEl;
    secondaryVideoRef.current = sEl;

    if (pEl && Number.isFinite(pEl.duration) && pEl.duration > 0) {
      onDurationSync(pEl.duration);
    }
  }, [
    lift.id,
    activeAngle.angleId,
    secondaryAngle,
    isDual,
    primaryVideoRef,
    secondaryVideoRef,
    onDurationSync,
  ]);

  // Keep playbackRate synchronized across mounted video elements
  useEffect(() => {
    for (const v of videoMapRef.current.values()) {
      v.playbackRate = speed;
    }
  }, [speed, lift.id, activeAngle.angleId, isDual]);

  // Ensure secondary video pauses whenever global playback pauses
  useEffect(() => {
    if (!isPlaying && secondaryVideoRef.current && !secondaryVideoRef.current.paused) {
      secondaryVideoRef.current.pause();
    }
  }, [isPlaying, isDual, secondaryVideoRef]);

  const handleViewportLoadedMetadata = useCallback(
    (angle: CameraAngle, v: HTMLVideoElement) => {
      if (Number.isFinite(v.duration) && v.duration > 0) {
        setAngleDurations((prev) =>
          prev[angle.angleId] === v.duration
            ? prev
            : { ...prev, [angle.angleId]: v.duration },
        );
      }
      v.playbackRate = speed;

      const dur =
        Number.isFinite(v.duration) && v.duration > 0
          ? v.duration
          : Number.POSITIVE_INFINITY;

      if (angle.angleId === activeAngle.angleId) {
        if (Number.isFinite(v.duration) && v.duration > 0) {
          onDurationSync(v.duration);
        }
        if (pendingSeekRef.current !== null) {
          const target = Math.min(dur, Math.max(0, pendingSeekRef.current));
          pendingSeekRef.current = null;
          v.currentTime = target;
          onTimeSync(target);
        }
        if (isPlaying && v.paused) {
          void v.play().catch(() => onPlayingSync(false));
        }
      } else if (isDual && secondaryAngle && angle.angleId === secondaryAngle.angleId) {
        const tPrimary = primaryVideoRef.current?.currentTime ?? currentTime;
        const expected2 = computeAlignedAngleTime(
          tPrimary,
          activeAngle.metrics,
          angle.metrics,
        );
        const clamped2 = Math.min(dur, Math.max(0, expected2));
        v.currentTime = clamped2;
        if (isPlaying && expected2 >= 0 && expected2 < dur && v.paused) {
          void v.play().catch(() => {});
        }
      }
    },
    [
      speed,
      activeAngle.angleId,
      activeAngle.metrics,
      isDual,
      secondaryAngle,
      pendingSeekRef,
      primaryVideoRef,
      currentTime,
      isPlaying,
      onDurationSync,
      onTimeSync,
      onPlayingSync,
    ],
  );

  // Master 60fps rAF sync loop (drives both primary + synchronized dual pane)
  useEffect(() => {
    if (!isPlaying) return;
    let rafId = 0;

    const tick = (now: number) => {
      const v1 = primaryVideoRef.current;
      if (v1 && !v1.paused) {
        let t1 = v1.currentTime;
        if (
          loopWindow &&
          activeAngle.metrics.liftWindowEndSec > activeAngle.metrics.liftWindowStartSec &&
          t1 >= activeAngle.metrics.liftWindowEndSec
        ) {
          t1 = activeAngle.metrics.liftWindowStartSec;
          v1.currentTime = t1;
        }
        painterMapRef.current.get(activeAngle.angleId)?.(t1);

        if (isDual && secondaryAngle) {
          const v2 = secondaryVideoRef.current;
          const offsetSec =
            secondaryAngle.metrics.concentricStartSec -
            activeAngle.metrics.concentricStartSec;
          const expected2 = t1 + offsetSec;
          if (v2) {
            const dur2 =
              Number.isFinite(v2.duration) && v2.duration > 0
                ? v2.duration
                : Number.POSITIVE_INFINITY;
            if (expected2 < 0) {
              if (!v2.paused) v2.pause();
              if (!v2.seeking && v2.currentTime > 0.02) {
                v2.currentTime = 0;
              }
            } else if (expected2 >= dur2) {
              if (!v2.paused) v2.pause();
              if (
                !v2.seeking &&
                Number.isFinite(dur2) &&
                Math.abs(v2.currentTime - dur2) > 0.08
              ) {
                v2.currentTime = dur2;
              }
            } else {
              if (v2.playbackRate !== speed) {
                v2.playbackRate = speed;
              }
              if (
                !v2.seeking &&
                v2.readyState >= 2 &&
                Math.abs(v2.currentTime - expected2) > 0.08
              ) {
                v2.currentTime = expected2;
              }
              if (v2.paused) {
                void v2.play().catch(() => {});
              }
            }
            painterMapRef.current.get(secondaryAngle.angleId)?.(v2.currentTime);
          }
        }

        if (now - lastReactSyncRef.current >= 24) {
          lastReactSyncRef.current = now;
          onTimeSync(t1);
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    isPlaying,
    loopWindow,
    isDual,
    speed,
    activeAngle.angleId,
    activeAngle.metrics.liftWindowStartSec,
    activeAngle.metrics.liftWindowEndSec,
    activeAngle.metrics.concentricStartSec,
    secondaryAngle,
    primaryVideoRef,
    secondaryVideoRef,
    onTimeSync,
  ]);

  const handlePrimaryPause = useCallback(() => {
    if (secondaryVideoRef.current && !secondaryVideoRef.current.paused) {
      secondaryVideoRef.current.pause();
    }
    onPlayingSync(false);
  }, [secondaryVideoRef, onPlayingSync]);

  const handlePrimaryEnded = useCallback(() => {
    if (secondaryVideoRef.current && !secondaryVideoRef.current.paused) {
      secondaryVideoRef.current.pause();
    }
    onPlayingSync(false);
  }, [secondaryVideoRef, onPlayingSync]);

  const handlePrimaryPlay = useCallback(() => {
    onPlayingSync(true);
  }, [onPlayingSync]);

  const fps = Math.max(1, activeAngle.calibration.fps || 30);
  const effectiveDuration = Math.max(
    0.1,
    angleDurations[activeAngle.angleId] ||
      duration ||
      activeAngle.trajectory[activeAngle.trajectory.length - 1]?.t ||
      1,
  );
  const currentFrameIdx = Math.max(0, Math.round(currentTime * fps));
  const totalFrames = Math.max(1, Math.round(effectiveDuration * fps));

  const liveSample = useMemo(
    () => interpolateFrameAtTime(activeAngle.trajectory, currentTime),
    [activeAngle.trajectory, currentTime],
  );

  const findStickingForAngle = useCallback(() => {
    const pts = activeAngle.trajectory;
    if (pts.length === 0) return null;
    const m = activeAngle.metrics;
    const concentric = pts.filter(
      (f) =>
        f.phase === "concentric" ||
        (f.t >= m.concentricStartSec && f.t <= m.concentricEndSec),
    );
    const pool = concentric.length > 0 ? concentric : pts;
    let best = pool[0];
    let bestDist = Math.abs(best.vyMs - m.minConcentricVelMs);
    for (const pt of pool) {
      const d = Math.abs(pt.vyMs - m.minConcentricVelMs);
      if (d < bestDist) {
        bestDist = d;
        best = pt;
      }
    }
    return best;
  }, [activeAngle]);

  const stickingFrame = useMemo(() => findStickingForAngle(), [findStickingForAngle]);

  const winLeftPct = Math.min(
    100,
    Math.max(0, (activeAngle.metrics.liftWindowStartSec / effectiveDuration) * 100),
  );
  const winWidthPct = Math.min(
    100 - winLeftPct,
    Math.max(
      0,
      ((activeAngle.metrics.liftWindowEndSec -
        activeAngle.metrics.liftWindowStartSec) /
        effectiveDuration) *
        100,
    ),
  );
  const conLeftPct = Math.min(
    100,
    Math.max(0, (activeAngle.metrics.concentricStartSec / effectiveDuration) * 100),
  );
  const conWidthPct = Math.min(
    100 - conLeftPct,
    Math.max(
      0,
      ((activeAngle.metrics.concentricEndSec -
        activeAngle.metrics.concentricStartSec) /
        effectiveDuration) *
        100,
    ),
  );
  const spPct = stickingFrame
    ? Math.min(100, Math.max(0, (stickingFrame.t / effectiveDuration) * 100))
    : null;

  const canConfirmCalibrate = Boolean(draftCircle && draftCircle.radiusPx >= 8);
  const effectivePlateMm =
    activeAngle.calibration.plateDiameterMm > 0
      ? activeAngle.calibration.plateDiameterMm
      : defaultPlateDiameterMm;
  const plateLabel = formatPlateDiameter(effectivePlateMm, unitSystem);
  const plateCompactLabel = formatPlateDiameter(effectivePlateMm, unitSystem, true);

  const secondaryMaxDuration = secondaryAngle
    ? angleDurations[secondaryAngle.angleId] ??
      secondaryAngle.trajectory[secondaryAngle.trajectory.length - 1]?.t
    : undefined;
  const secondaryDisplayTime = secondaryAngle
    ? computeAlignedAngleTime(
        currentTime,
        activeAngle.metrics,
        secondaryAngle.metrics,
        secondaryMaxDuration,
      )
    : 0;

  return (
    <main className="flex-1 min-w-0 flex flex-col bg-[#09090B] lg:h-full">
      {/* Compact Stage Header (Mobile Drawer + Quick Nav + Angle Switcher) */}
      <header className="min-h-11 px-2.5 sm:px-3.5 py-1.5 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[#111113]/60">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 flex-1">
          <button
            type="button"
            onClick={onOpenMobileDrawer}
            title="Open attempt list"
            aria-label="Open attempt list"
            className="lg:hidden inline-flex items-center gap-1 h-7 px-2 rounded bg-[#18181B] border border-white/[0.08] text-[11px] font-medium text-zinc-200 hover:text-white shrink-0 cursor-pointer"
          >
            <PanelLeftOpen className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
            <span className="hidden sm:inline">Lifts</span>
          </button>
          {railCollapsed && (
            <button
              type="button"
              onClick={onExpandRail}
              title="Show attempt rail"
              aria-label="Show attempt rail"
              className="hidden lg:inline-flex items-center justify-center w-6 h-6 rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] cursor-pointer shrink-0"
            >
              <PanelLeftOpen className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          )}
          {liftCount > 1 && (
            <div className="lg:hidden inline-flex items-center rounded bg-[#09090B] border border-white/[0.08] shrink-0">
              <button
                type="button"
                onClick={() => onStepLift(-1)}
                aria-label="Previous lift"
                className="w-6 h-7 inline-flex items-center justify-center text-zinc-400 hover:text-zinc-100 cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" strokeWidth={1.6} />
              </button>
              <button
                type="button"
                onClick={() => onStepLift(1)}
                aria-label="Next lift"
                className="w-6 h-7 inline-flex items-center justify-center text-zinc-400 hover:text-zinc-100 border-l border-white/[0.08] cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" strokeWidth={1.6} />
              </button>
            </div>
          )}
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            title={outcomeLabel(lift.outcome)}
            style={{ backgroundColor: outcomeColor(lift.outcome) }}
          />
          <h2 className="text-[12px] sm:text-[13px] font-semibold text-zinc-100 truncate shrink-0 max-w-[130px] sm:max-w-[200px]">
            {lift.label}
          </h2>
          <span className="text-zinc-600 text-xs shrink-0">·</span>
          <span className="text-[11px] sm:text-[12px] font-mono tabular-nums text-zinc-200 shrink-0">
            {formatLoad(lift.loadKg, unitSystem)}
          </span>
          {lift.rpe !== null && lift.rpe !== undefined && (
            <>
              <span className="hidden sm:inline text-zinc-600 text-xs shrink-0">·</span>
              <span className="hidden sm:inline text-[12px] font-mono tabular-nums text-zinc-400 shrink-0">
                RPE {formatRpe(lift.rpe)}
              </span>
            </>
          )}
          <span className="hidden xl:inline text-zinc-600 text-xs shrink-0">·</span>
          <span className="hidden xl:inline text-[12px] text-zinc-400 truncate">
            {lift.sessionName}
          </span>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {hasMultiAngles && (
            <div
              role="group"
              aria-label="Camera angle view"
              className="inline-flex items-center bg-[#18181B] p-0.5 rounded-lg border border-white/[0.08]"
            >
              {angles.map((angle) => {
                const active =
                  stageMode === "single" && activeAngle.angleId === angle.angleId;
                return (
                  <button
                    key={angle.angleId}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectSingleAngle(angle.angleId)}
                    title={`Switch to ${angle.angleLabel} (a)`}
                    className={`h-6 px-2 rounded-md text-[11px] font-medium cursor-pointer ${
                      active
                        ? "bg-[#27272A] text-zinc-100"
                        : "bg-transparent text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {angle.angleLabel}
                  </button>
                );
              })}
              <button
                type="button"
                aria-pressed={isDual}
                onClick={onToggleDual}
                title="Dual synchronized view (d)"
                className={`h-6 px-2 rounded-md text-[11px] font-medium cursor-pointer ${
                  isDual
                    ? "bg-[#27272A] text-zinc-100"
                    : "bg-transparent text-zinc-400 hover:text-zinc-200"
                }`}
              >
                Dual
              </button>
            </div>
          )}

          {liveSample && (
            <span className="hidden sm:inline-flex px-2 py-0.5 rounded text-[11px] font-mono tabular-nums bg-[#18181B] border border-white/[0.08] text-zinc-300">
              {phaseLabel(liveSample.phase)}
            </span>
          )}
          <button
            type="button"
            onClick={onToggleCompare}
            className={`hidden md:inline-flex items-center gap-1.5 h-7 px-2.5 rounded text-[11px] font-medium border cursor-pointer ${
              compareActive
                ? "bg-[#18181B] text-[#38BDF8] border-white/[0.16]"
                : "bg-transparent text-zinc-400 hover:text-zinc-100 border-white/[0.08]"
            }`}
          >
            <GitCompare className="w-3 h-3" strokeWidth={1.5} />
            <span>Compare</span>
          </button>
        </div>
      </header>

      {/* Center Video + Pixel-Aligned 2D Bar Path Stage (Single or Synchronized Dual) */}
      <div className="stage-viewport-shell lg:flex-1 relative bg-black overflow-hidden select-none">
        {isDual && dualPair ? (
          <div className="grid grid-cols-2 w-full h-full divide-x divide-[#27272A]">
            {dualPair.map((paneAngle) => {
              const isPanePrimary = paneAngle.angleId === activeAngle.angleId;
              return (
                <AngleViewport
                  key={paneAngle.angleId}
                  liftId={lift.id}
                  angle={paneAngle}
                  isPrimary={isPanePrimary}
                  showPaneHeader
                  displayTime={isPanePrimary ? currentTime : secondaryDisplayTime}
                  isPlaying={isPlaying}
                  speed={speed}
                  overlays={overlays}
                  isCalibrating={isCalibrating}
                  draftCircle={draftCircle}
                  unitSystem={unitSystem}
                  velocityUnit={velocityUnit}
                  onDraftCircleChange={setDraftCircle}
                  onSelectPrimary={() => {
                    if (!isPanePrimary) {
                      onSelectDualPrimary(paneAngle.angleId);
                    }
                  }}
                  onVideoRef={handleVideoRef}
                  onRegisterPainter={handleRegisterPainter}
                  onLoadedMetadata={handleViewportLoadedMetadata}
                  onPrimaryTimeUpdate={onTimeSync}
                  onPrimaryPlay={handlePrimaryPlay}
                  onPrimaryPause={handlePrimaryPause}
                  onPrimaryEnded={handlePrimaryEnded}
                />
              );
            })}
          </div>
        ) : (
          <AngleViewport
            liftId={lift.id}
            angle={activeAngle}
            isPrimary
            showPaneHeader={false}
            displayTime={currentTime}
            isPlaying={isPlaying}
            speed={speed}
            overlays={overlays}
            isCalibrating={isCalibrating}
            draftCircle={draftCircle}
            unitSystem={unitSystem}
            velocityUnit={velocityUnit}
            onDraftCircleChange={setDraftCircle}
            onVideoRef={handleVideoRef}
            onRegisterPainter={handleRegisterPainter}
            onLoadedMetadata={handleViewportLoadedMetadata}
            onPrimaryTimeUpdate={onTimeSync}
            onPrimaryPlay={handlePrimaryPlay}
            onPrimaryPause={handlePrimaryPause}
            onPrimaryEnded={handlePrimaryEnded}
          />
        )}

        {/* Calibration Bar Docked Bottom-Center when Active */}
        {isCalibrating && (
          <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex flex-wrap items-center gap-2.5 px-3 py-2 rounded-md bg-[#111113]/95 border border-white/[0.14] shadow-xl max-w-[94%]">
            <div className="flex items-center gap-2 text-[11px]">
              <Crosshair className="w-3.5 h-3.5 text-[#F59E0B]" strokeWidth={1.6} />
              <span className="text-zinc-200 font-medium">
                {draftCircle
                  ? `Center (${Math.round(draftCircle.centerX)}, ${Math.round(draftCircle.centerY)}) · r ${draftCircle.radiusPx.toFixed(1)} px`
                  : `Click center of ${plateLabel} plate and drag to outer rim`}
              </span>
              <span className="text-zinc-500 font-mono tabular-nums">
                {hasMultiAngles ? `${activeAngle.angleLabel} · ` : ""}Seed F {currentFrameIdx}
              </span>
            </div>
            <div className="flex items-center gap-1.5 ml-auto">
              {draftCircle && (
                <button
                  type="button"
                  onClick={() => setDraftCircle(null)}
                  disabled={isRetracking}
                  className="h-7 px-2 rounded text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" strokeWidth={1.5} />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={onToggleCalibrate}
                disabled={isRetracking}
                className="h-7 px-2.5 rounded text-[11px] text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!canConfirmCalibrate || isRetracking}
                onClick={() => {
                  if (!draftCircle) return;
                  const includeAngleId = Boolean(lift.angles && lift.angles.length > 0);
                  void onConfirmRetrack({
                    ...(includeAngleId ? { angleId: activeAngle.angleId } : {}),
                    plateCenterPx: [
                      Math.round(draftCircle.centerX * 10) / 10,
                      Math.round(draftCircle.centerY * 10) / 10,
                    ],
                    plateRadiusPx: Math.round(draftCircle.radiusPx * 10) / 10,
                    seedFrame: currentFrameIdx,
                  });
                }}
                className="h-7 px-2.5 rounded text-[11px] font-medium bg-[#F59E0B] text-zinc-950 hover:bg-[#FBBF24] disabled:opacity-40 cursor-pointer"
              >
                {isRetracking ? "Retracking..." : "Apply Retrack"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Tactile Transport & Overlay Controls Bar */}
      <footer className="border-t border-white/[0.08] bg-[#111113] px-2.5 sm:px-3.5 py-2 flex flex-col gap-2 shrink-0">
        {/* Precision Timeline Scrubber */}
        <div className="flex items-center gap-2.5 sm:gap-3">
          <span className="text-[11px] font-mono tabular-nums text-zinc-200 w-[48px] sm:w-[52px] shrink-0">
            {currentTime.toFixed(2)} s
          </span>

          <div className="relative flex-1 h-7 sm:h-5 flex items-center">
            <div className="w-full h-1.5 sm:h-1 rounded-full bg-zinc-800 relative overflow-hidden">
              <div
                className="absolute top-0 bottom-0"
                style={{
                  left: `${winLeftPct}%`,
                  width: `${winWidthPct}%`,
                  backgroundColor: "rgba(255, 255, 255, 0.16)",
                }}
              />
              <div
                className="absolute top-0 bottom-0"
                style={{
                  left: `${conLeftPct}%`,
                  width: `${conWidthPct}%`,
                  backgroundColor: "rgba(34, 197, 94, 0.42)",
                }}
              />
              {spPct !== null && (
                <div
                  className="absolute top-0 bottom-0 w-[2px]"
                  style={{
                    left: `${spPct}%`,
                    backgroundColor: VELOCITY_HEX.grind,
                  }}
                />
              )}
            </div>
            <input
              type="range"
              min={0}
              max={effectiveDuration}
              step={1 / fps}
              value={Math.min(effectiveDuration, currentTime)}
              aria-label="Seek video frame"
              onChange={(e) => onSeek(Number(e.target.value))}
              className="studio-scrubber absolute inset-0 w-full h-full"
            />
          </div>

          <span className="text-[10px] sm:text-[11px] font-mono tabular-nums text-zinc-500 shrink-0 text-right">
            F {String(currentFrameIdx).padStart(4, "0")}/{String(totalFrames).padStart(4, "0")}
          </span>
        </div>

        {/* Instrument Transport Controls + Scrollable Overlay Strip on Mobile */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2">
          <div className="flex items-center gap-1.5 sm:gap-1">
            <button
              type="button"
              onClick={onTogglePlay}
              title={isPlaying ? "Pause (Space)" : "Play (Space)"}
              aria-label={isPlaying ? "Pause video" : "Play video"}
              className="h-8 w-9 sm:h-7 sm:w-8 inline-flex items-center justify-center rounded bg-zinc-100 text-zinc-950 hover:bg-white active:scale-[0.98] cursor-pointer shrink-0"
            >
              {isPlaying ? (
                <Pause className="w-3.5 h-3.5" strokeWidth={2} />
              ) : (
                <Play className="w-3.5 h-3.5 ml-0.5" strokeWidth={2} />
              )}
            </button>

            <button
              type="button"
              onClick={() => onStepFrame(-1)}
              title="Previous frame (Left Arrow)"
              aria-label="Step back 1 frame"
              className="h-8 sm:h-7 px-2.5 sm:px-2 inline-flex items-center gap-1 rounded bg-[#09090B] hover:bg-[#18181B] border border-white/[0.08] text-[11px] font-mono tabular-nums text-zinc-300 cursor-pointer shrink-0"
            >
              <SkipBack className="w-3 h-3" strokeWidth={1.6} />
              <span>1f</span>
            </button>

            <button
              type="button"
              onClick={() => onStepFrame(1)}
              title="Next frame (Right Arrow)"
              aria-label="Step forward 1 frame"
              className="h-8 sm:h-7 px-2.5 sm:px-2 inline-flex items-center gap-1 rounded bg-[#09090B] hover:bg-[#18181B] border border-white/[0.08] text-[11px] font-mono tabular-nums text-zinc-300 cursor-pointer shrink-0"
            >
              <span>1f</span>
              <SkipForward className="w-3 h-3" strokeWidth={1.6} />
            </button>

            {/* Speed Segmented Track (Concentric radius: rounded-md p-0.5 -> rounded-[4px]) */}
            <div
              role="group"
              aria-label="Playback speed"
              className="ml-auto sm:ml-1 inline-flex items-center p-0.5 rounded-md bg-[#09090B] border border-white/[0.08] shrink-0"
            >
              {SPEEDS.map((s) => {
                const active = speed === s;
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => onSetSpeed(s)}
                    className={`px-2 h-7 sm:h-6 rounded-[4px] text-[11px] font-mono tabular-nums cursor-pointer ${
                      active
                        ? "bg-[#18181B] text-zinc-100"
                        : "text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {s}×
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5 sm:pb-0">
            <button
              type="button"
              onClick={onToggleLoopWindow}
              title="Loop active lift window (l)"
              aria-pressed={loopWindow}
              className={`h-7 px-2.5 inline-flex items-center gap-1.5 rounded text-[11px] font-medium border cursor-pointer shrink-0 ${
                loopWindow
                  ? "bg-[#18181B] text-zinc-100 border-white/[0.20]"
                  : "bg-[#09090B] text-zinc-400 hover:text-zinc-200 border-white/[0.08]"
              }`}
            >
              <Repeat className="w-3 h-3" strokeWidth={1.6} />
              <span>Lift Window</span>
            </button>

            {(
              [
                { key: "path", label: "Path" },
                { key: "plumb", label: "Plumb" },
                { key: "plate", label: "Plate" },
                { key: "fullTrail", label: "Full Trail" },
              ] as const
            ).map(({ key, label }) => {
              const active = overlays[key];
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onToggleOverlay(key)}
                  className={`h-7 px-2 rounded text-[11px] font-medium border cursor-pointer shrink-0 ${
                    active
                      ? "bg-[#18181B] text-zinc-100 border-white/[0.18]"
                      : "bg-transparent text-zinc-500 hover:text-zinc-300 border-white/[0.06]"
                  }`}
                >
                  {label}
                </button>
              );
            })}

            <button
              type="button"
              onClick={onToggleCalibrate}
              disabled={isRetracking}
              title={`Calibrate ${plateCompactLabel} plate radius (Shift+K)`}
              aria-pressed={isCalibrating}
              className={`h-7 px-2.5 inline-flex items-center gap-1.5 rounded text-[11px] font-medium border cursor-pointer shrink-0 ${
                isCalibrating
                  ? "bg-[#F59E0B] text-zinc-950 border-[#F59E0B]"
                  : "bg-[#09090B] text-zinc-200 hover:bg-[#18181B] border-white/[0.12]"
              }`}
            >
              <Crosshair className="w-3 h-3" strokeWidth={1.6} />
              <span>Calibrate {plateCompactLabel}</span>
            </button>
          </div>
        </div>
      </footer>
    </main>
  );
}
