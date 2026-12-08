import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type {
  CameraAngle,
  OverlayFlags,
  PlaybackSpeed,
  UnitSystem,
  VelocityUnit,
} from "../types/lift";
import { renderAngleOverlay } from "../utils/canvasOverlay";
import type { DraftCircle } from "../utils/canvasOverlay";
import { formatVelocityWithUnit, velocityColor } from "../utils/format";
import { interpolateFrameAtTime } from "../utils/kinematics";

interface AngleViewportProps {
  liftId: string;
  angle: CameraAngle;
  isPrimary: boolean;
  showPaneHeader: boolean;
  displayTime: number;
  isPlaying: boolean;
  speed: PlaybackSpeed;
  overlays: OverlayFlags;
  isCalibrating: boolean;
  draftCircle: DraftCircle | null;
  unitSystem: UnitSystem;
  velocityUnit: VelocityUnit;
  onDraftCircleChange: (circle: DraftCircle | null) => void;
  onSelectPrimary?: () => void;
  onVideoRef: (angleId: string, el: HTMLVideoElement | null) => void;
  onRegisterPainter: (angleId: string, fn: ((timeSec: number) => void) | null) => void;
  onLoadedMetadata: (angle: CameraAngle, v: HTMLVideoElement) => void;
  onPrimaryTimeUpdate: (t: number) => void;
  onPrimaryPlay: () => void;
  onPrimaryPause: () => void;
  onPrimaryEnded: () => void;
}

export function AngleViewport({
  liftId,
  angle,
  isPrimary,
  showPaneHeader,
  displayTime,
  isPlaying,
  speed,
  overlays,
  isCalibrating,
  draftCircle,
  unitSystem,
  velocityUnit,
  onDraftCircleChange,
  onSelectPrimary,
  onVideoRef,
  onRegisterPainter,
  onLoadedMetadata,
  onPrimaryTimeUpdate,
  onPrimaryPlay,
  onPrimaryPause,
  onPrimaryEnded,
}: AngleViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [containerSize, setContainerSize] = useState({ width: 600, height: 480 });
  const [naturalDims, setNaturalDims] = useState<{ w: number; h: number } | null>(
    null,
  );
  const [videoError, setVideoError] = useState<string | null>(null);
  const [isDraggingCircle, setIsDraggingCircle] = useState(false);

  useEffect(() => {
    setNaturalDims(null);
    setVideoError(null);
    setIsDraggingCircle(false);
  }, [liftId, angle.angleId, angle.videoUrl]);

  useEffect(() => {
    if (!isCalibrating) {
      setIsDraggingCircle(false);
    }
  }, [isCalibrating]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize({ width: rect.width, height: rect.height });
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const coordW =
    angle.calibration.videoWidth > 0
      ? angle.calibration.videoWidth
      : naturalDims?.w || 1080;
  const coordH =
    angle.calibration.videoHeight > 0
      ? angle.calibration.videoHeight
      : naturalDims?.h || 1920;

  const fitted = useMemo(() => {
    const aspectW = naturalDims?.w || coordW;
    const aspectH = naturalDims?.h || coordH;
    const availW = Math.max(40, containerSize.width - 8);
    const availH = Math.max(40, containerSize.height - 8);
    const scale = Math.min(availW / aspectW, availH / aspectH);
    return {
      width: Math.max(1, Math.floor(aspectW * scale)),
      height: Math.max(1, Math.floor(aspectH * scale)),
    };
  }, [containerSize, naturalDims, coordW, coordH]);

  const paint = useCallback(
    (timeSec: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      renderAngleOverlay({
        canvas,
        angle,
        timeSec,
        fittedWidth: fitted.width,
        fittedHeight: fitted.height,
        coordW,
        coordH,
        overlays,
        isCalibrating: isPrimary && isCalibrating,
        draftCircle: isPrimary ? draftCircle : null,
        unitSystem,
        velocityUnit,
      });
    },
    [
      angle,
      fitted.width,
      fitted.height,
      coordW,
      coordH,
      overlays,
      isPrimary,
      isCalibrating,
      draftCircle,
      unitSystem,
      velocityUnit,
    ],
  );

  useEffect(() => {
    onRegisterPainter(angle.angleId, paint);
    return () => onRegisterPainter(angle.angleId, null);
  }, [onRegisterPainter, angle.angleId, paint]);

  useEffect(() => {
    paint(displayTime);
  }, [paint, displayTime]);

  const videoRefCallback = useCallback(
    (el: HTMLVideoElement | null) => {
      onVideoRef(angle.angleId, el);
    },
    [onVideoRef, angle.angleId],
  );

  const toVideoCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = ((clientX - rect.left) / rect.width) * coordW;
    const y = ((clientY - rect.top) / rect.height) * coordH;
    return {
      x: Math.min(coordW, Math.max(0, x)),
      y: Math.min(coordH, Math.max(0, y)),
    };
  };

  const handleCanvasPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!isCalibrating || !isPrimary) return;
    const pt = toVideoCoords(e.clientX, e.clientY);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDraggingCircle(true);
    onDraftCircleChange({ centerX: pt.x, centerY: pt.y, radiusPx: 2 });
  };

  const handleCanvasPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!isCalibrating || !isPrimary || !isDraggingCircle || !draftCircle) return;
    const pt = toVideoCoords(e.clientX, e.clientY);
    if (!pt) return;
    const radiusPx = Math.max(
      4,
      Math.hypot(pt.x - draftCircle.centerX, pt.y - draftCircle.centerY),
    );
    onDraftCircleChange({ ...draftCircle, radiusPx });
  };

  const handleCanvasPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingCircle) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsDraggingCircle(false);
  };

  const paneSample = useMemo(
    () => (showPaneHeader ? interpolateFrameAtTime(angle.trajectory, displayTime) : null),
    [showPaneHeader, angle.trajectory, displayTime],
  );

  const canCalibratePane = isCalibrating && isPrimary;

  return (
    <div className="flex flex-col min-w-0 min-h-0 h-full">
      {showPaneHeader && (
        <button
          type="button"
          onClick={onSelectPrimary}
          aria-pressed={isPrimary}
          title={
            isPrimary
              ? `${angle.angleLabel} drives Telemetry and Velocity Chart`
              : `Click to drive Telemetry and Velocity Chart from ${angle.angleLabel}`
          }
          className={`h-7 sm:h-8 px-2 sm:px-3 border-b border-white/[0.06] flex items-center justify-between gap-1.5 sm:gap-2 text-left shrink-0 cursor-pointer ${
            isPrimary
              ? "bg-[#18181B] text-zinc-100"
              : "bg-[#111113]/60 text-zinc-400 hover:bg-[#18181B]/60 hover:text-zinc-200"
          }`}
        >
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isPrimary ? "bg-zinc-100" : "bg-zinc-700"
              }`}
            />
            <span className="text-[11px] font-medium truncate">
              {angle.angleLabel}
            </span>
            {isPrimary && (
              <span className="hidden sm:inline text-[10px] font-mono text-zinc-400 shrink-0">
                Telemetry
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 text-[10px] font-mono tabular-nums shrink-0">
            {paneSample && (
              <span style={{ color: velocityColor(paneSample.vyMs, paneSample.phase) }}>
                {formatVelocityWithUnit(paneSample.vyMs, velocityUnit, 2, true)}
              </span>
            )}
            <span className="hidden sm:inline text-zinc-500">{displayTime.toFixed(2)} s</span>
          </div>
        </button>
      )}

      <div
        ref={containerRef}
        className="flex-1 min-h-0 relative flex items-center justify-center bg-black overflow-hidden"
      >
        <div
          className="relative bg-[#09090B] border border-white/[0.06] overflow-hidden"
          style={{ width: fitted.width, height: fitted.height }}
        >
          <video
            key={`${liftId}:${angle.angleId}:${angle.videoUrl}`}
            ref={videoRefCallback}
            src={angle.videoUrl}
            playsInline
            muted
            preload="auto"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (v.videoWidth > 0 && v.videoHeight > 0) {
                setNaturalDims({ w: v.videoWidth, h: v.videoHeight });
              }
              v.playbackRate = speed;
              onLoadedMetadata(angle, v);
              paint(v.currentTime);
            }}
            onTimeUpdate={(e) => {
              if (isPrimary && !isPlaying) {
                onPrimaryTimeUpdate(e.currentTarget.currentTime);
              }
            }}
            onPlay={() => {
              if (isPrimary) onPrimaryPlay();
            }}
            onPause={() => {
              if (isPrimary) onPrimaryPause();
            }}
            onEnded={() => {
              if (isPrimary) onPrimaryEnded();
            }}
            onError={() => {
              setVideoError("Video stream unavailable — displaying calibrated trajectory");
            }}
            className="w-full h-full block object-fill"
          />

          <canvas
            ref={canvasRef}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
            onPointerCancel={handleCanvasPointerUp}
            className={`absolute inset-0 w-full h-full ${
              canCalibratePane ? "cursor-crosshair touch-none" : "pointer-events-none"
            }`}
          />

          {videoError && (
            <div className="absolute top-3 left-3 px-2.5 py-1 rounded bg-[#111113]/90 border border-white/[0.10] text-[11px] text-zinc-400">
              {videoError}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
