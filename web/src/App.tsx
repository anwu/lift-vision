import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, PanelLeftOpen, RefreshCw, Upload } from "lucide-react";
import {
  DEFAULT_STUDIO_CONFIG,
  deleteLift,
  fetchConfig,
  fetchHealth,
  fetchLiftDetail,
  fetchLifts,
  retrackLift,
  uploadLiftClip,
} from "./api/lifts";
import { AttemptRail } from "./components/AttemptRail";
import { TelemetryDeck } from "./components/TelemetryDeck";
import { UploadModal } from "./components/UploadModal";
import { VideoStage } from "./components/VideoStage";
import type {
  LiftAnalysis,
  LiftSummary,
  OverlayFlags,
  PlaybackSpeed,
  RailViewMode,
  RetrackRequest,
  StageViewMode,
  StudioConfig,
  StudioState,
  UnitSystem,
  UploadLiftPayload,
  VelocityUnit,
} from "./types/lift";
import {
  applyAngleToLift,
  computeAlignedAngleTime,
  getDisplayedLifts,
  orderLiftsByGroup,
  resolveActiveAngle,
  resolveLiftAngles,
} from "./utils/lifts";

const UNIT_SYSTEM_STORAGE_KEY = "lift-vision:unit-system";
const VELOCITY_UNIT_STORAGE_KEY = "lift-vision:velocity-unit";

function readStoredUnitSystem(): UnitSystem | null {
  try {
    const raw = window.localStorage.getItem(UNIT_SYSTEM_STORAGE_KEY);
    return raw === "metric" || raw === "imperial" ? raw : null;
  } catch {
    return null;
  }
}

function readStoredVelocityUnit(): VelocityUnit | null {
  try {
    const raw = window.localStorage.getItem(VELOCITY_UNIT_STORAGE_KEY);
    return raw === "m/s" || raw === "ft/s" ? raw : null;
  } catch {
    return null;
  }
}

function upsertLiftSummary(
  lifts: LiftSummary[],
  analysis: LiftAnalysis,
): LiftSummary[] {
  const summary: LiftSummary = {
    id: analysis.id,
    label: analysis.label,
    sessionDate: analysis.sessionDate,
    sessionName: analysis.sessionName,
    liftType: analysis.liftType,
    attemptNum: analysis.attemptNum,
    loadKg: analysis.loadKg,
    rpe: analysis.rpe,
    outcome: analysis.outcome,
    videoUrl: analysis.videoUrl,
    angleCount: analysis.angleCount ?? analysis.angles?.length ?? 1,
    metrics: analysis.metrics,
  };
  const exists = lifts.some((item) => item.id === summary.id);
  const next = exists
    ? lifts.map((item) => (item.id === summary.id ? summary : item))
    : [summary, ...lifts];
  return orderLiftsByGroup(next);
}

export function App() {
  const [state, setState] = useState<StudioState>({ status: "idle" });
  const [backendHealthy, setBackendHealthy] = useState<boolean | null>(null);
  const [studioConfig, setStudioConfig] = useState<StudioConfig>(DEFAULT_STUDIO_CONFIG);
  const [unitSystem, setUnitSystem] = useState<UnitSystem>(
    () => readStoredUnitSystem() ?? DEFAULT_STUDIO_CONFIG.unitSystem,
  );
  const [velocityUnit, setVelocityUnit] = useState<VelocityUnit>(
    () => readStoredVelocityUnit() ?? DEFAULT_STUDIO_CONFIG.velocityUnit,
  );

  const [railCollapsed, setRailCollapsed] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [railView, setRailView] = useState<RailViewMode>("lift");
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadResetTick, setUploadResetTick] = useState(0);
  const [isDeleting, setIsDeleting] = useState(false);

  const [selectedAngleId, setSelectedAngleId] = useState<string | null>(null);
  const [stageMode, setStageMode] = useState<StageViewMode>("single");

  const [isCalibrating, setIsCalibrating] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState<PlaybackSpeed>(1);
  const [loopWindow, setLoopWindow] = useState(false);
  const [overlays, setOverlays] = useState<OverlayFlags>({
    path: true,
    plumb: true,
    plate: false,
    fullTrail: false,
  });

  const primaryVideoRef = useRef<HTMLVideoElement | null>(null);
  const secondaryVideoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const cacheRef = useRef<Map<string, LiftAnalysis>>(new Map());
  const detailAbortRef = useRef<AbortController | null>(null);
  const compareAbortRef = useRef<AbortController | null>(null);

  const lifts =
    state.status === "ready" ||
    state.status === "retracking" ||
    state.status === "uploading" ||
    state.status === "error"
      ? state.lifts
      : [];

  const activeLift =
    state.status === "ready" || state.status === "retracking"
      ? state.activeLift
      : state.status === "uploading" || state.status === "error"
        ? state.activeLift
        : null;

  const compareLift =
    state.status === "ready" || state.status === "retracking"
      ? state.compareLift
      : state.status === "uploading" || state.status === "error"
        ? state.compareLift
        : null;

  const displayedLifts = useMemo(
    () => getDisplayedLifts(lifts, railView),
    [lifts, railView],
  );

  const activeAngles = useMemo(
    () => (activeLift ? resolveLiftAngles(activeLift) : []),
    [activeLift],
  );

  const activeAngle = useMemo(
    () => (activeLift ? resolveActiveAngle(activeLift, selectedAngleId) : null),
    [activeLift, selectedAngleId],
  );

  const effectiveLift = useMemo(
    () =>
      activeLift && activeAngle
        ? applyAngleToLift(activeLift, activeAngle)
        : null,
    [activeLift, activeAngle],
  );

  const isDualActive = Boolean(
    activeLift && activeAngles.length > 1 && stageMode === "dual",
  );

  const secondaryAngle = useMemo(() => {
    if (!isDualActive || !activeAngle || activeAngles.length < 2) return null;
    const firstTwo = activeAngles.slice(0, 2);
    const pair = firstTwo.some((a) => a.angleId === activeAngle.angleId)
      ? firstTwo
      : [activeAngle, activeAngles[0]];
    return pair[0].angleId === activeAngle.angleId ? pair[1] : pair[0];
  }, [isDualActive, activeAngles, activeAngle]);

  const handleChangeUnitSystem = useCallback((next: UnitSystem) => {
    setUnitSystem(next);
    try {
      window.localStorage.setItem(UNIT_SYSTEM_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota/privacy restrictions
    }
  }, []);

  const handleChangeVelocityUnit = useCallback((next: VelocityUnit) => {
    setVelocityUnit(next);
    try {
      window.localStorage.setItem(VELOCITY_UNIT_STORAGE_KEY, next);
    } catch {
      // Ignore storage quota/privacy restrictions
    }
  }, []);

  const applyLoadedLift = useCallback(
    (
      detail: LiftAnalysis,
      currentLifts: LiftSummary[],
      currentCompare: LiftAnalysis | null,
    ) => {
      const defaultAngle = resolveActiveAngle(detail, null);
      const initialTime = Math.max(0, defaultAngle.metrics.liftWindowStartSec - 0.1);
      const nextCompare =
        currentCompare?.id === detail.id ? null : currentCompare;

      setSelectedAngleId(defaultAngle.angleId);
      pendingSeekRef.current = initialTime;
      setCurrentTime(initialTime);
      setIsPlaying(false);
      setIsCalibrating(false);
      setState({
        status: "ready",
        lifts: currentLifts,
        activeLift: detail,
        compareLift: nextCompare,
      });
    },
    [],
  );

  const loadDetail = useCallback(
    async (
      id: string,
      currentLifts: LiftSummary[],
      currentCompare: LiftAnalysis | null,
    ) => {
      detailAbortRef.current?.abort();
      const cached = cacheRef.current.get(id);
      if (cached) {
        applyLoadedLift(cached, currentLifts, currentCompare);
        return;
      }

      const controller = new AbortController();
      detailAbortRef.current = controller;

      try {
        const detail = await fetchLiftDetail(id, controller.signal);
        cacheRef.current.set(detail.id, detail);
        applyLoadedLift(detail, currentLifts, currentCompare);
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        setState((prev) => ({
          status: "error",
          message:
            err instanceof Error ? err.message : "Failed to load lift telemetry.",
          lifts:
            prev.status === "ready" ||
            prev.status === "retracking" ||
            prev.status === "uploading" ||
            prev.status === "error"
              ? prev.lifts
              : currentLifts,
          activeLift:
            prev.status === "ready" ||
            prev.status === "retracking" ||
            prev.status === "uploading" ||
            prev.status === "error"
              ? prev.activeLift
              : null,
          compareLift:
            prev.status === "ready" ||
            prev.status === "retracking" ||
            prev.status === "uploading" ||
            prev.status === "error"
              ? prev.compareLift
              : null,
        }));
      }
    },
    [applyLoadedLift],
  );

  const initializeStudio = useCallback(async () => {
    setState({ status: "loading" });
    try {
      const [healthResult, configResult, listResult] = await Promise.allSettled([
        fetchHealth(),
        fetchConfig(),
        fetchLifts(),
      ]);

      setBackendHealthy(
        healthResult.status === "fulfilled" && healthResult.value.status === "ok",
      );

      if (configResult.status === "fulfilled") {
        setStudioConfig(configResult.value);
        if (!readStoredUnitSystem()) {
          setUnitSystem(configResult.value.unitSystem);
        }
        if (!readStoredVelocityUnit()) {
          setVelocityUnit(configResult.value.velocityUnit);
        }
      }

      if (listResult.status === "rejected") {
        throw listResult.reason;
      }

      const ordered = orderLiftsByGroup(listResult.value);
      if (ordered.length === 0) {
        setState({
          status: "empty",
          lifts: [],
          activeLift: null,
          compareLift: null,
        });
        return;
      }

      await loadDetail(ordered[0].id, ordered, null);
    } catch (err) {
      setBackendHealthy(false);
      const message =
        err instanceof TypeError
          ? "Unable to connect to the local Lift Vision backend."
          : err instanceof Error
            ? err.message
            : "Unable to connect to the local Lift Vision backend.";
      setState({
        status: "error",
        message,
        lifts: [],
        activeLift: null,
        compareLift: null,
      });
    }
  }, [loadDetail]);

  useEffect(() => {
    void initializeStudio();
    return () => {
      detailAbortRef.current?.abort();
      compareAbortRef.current?.abort();
    };
  }, [initializeStudio]);

  const handleSelectAttempt = useCallback(
    (id: string) => {
      setMobileDrawerOpen(false);
      if (activeLift?.id === id && state.status === "ready") return;
      void loadDetail(id, lifts, compareLift);
    },
    [activeLift?.id, state.status, loadDetail, lifts, compareLift],
  );

  const handleStepLift = useCallback(
    (delta: -1 | 1) => {
      if (displayedLifts.length <= 1) return;
      const currIdx = displayedLifts.findIndex((l) => l.id === activeLift?.id);
      const nextIdx =
        currIdx < 0
          ? 0
          : (currIdx + delta + displayedLifts.length) % displayedLifts.length;
      handleSelectAttempt(displayedLifts[nextIdx].id);
    },
    [displayedLifts, activeLift?.id, handleSelectAttempt],
  );

  const handleSelectSingleAngle = useCallback(
    (nextAngleId: string) => {
      if (!activeLift || !activeAngle) return;
      const targetAngle = activeAngles.find((a) => a.angleId === nextAngleId);
      if (!targetAngle) return;
      if (stageMode === "single" && nextAngleId === activeAngle.angleId) return;

      const liveT = primaryVideoRef.current?.currentTime ?? currentTime;
      const rawTarget = computeAlignedAngleTime(
        liveT,
        activeAngle.metrics,
        targetAngle.metrics,
      );
      const trajMax = targetAngle.trajectory[targetAngle.trajectory.length - 1]?.t;
      const previewTarget =
        trajMax !== undefined && trajMax > 0
          ? Math.min(trajMax, rawTarget)
          : rawTarget;

      pendingSeekRef.current = rawTarget;
      setStageMode("single");
      setSelectedAngleId(nextAngleId);
      setCurrentTime(previewTarget);
      setIsCalibrating(false);
    },
    [activeLift, activeAngle, activeAngles, stageMode, currentTime],
  );

  const handleSelectDualPrimary = useCallback(
    (nextAngleId: string) => {
      if (!activeLift || !activeAngle || nextAngleId === activeAngle.angleId) return;
      const targetAngle = activeAngles.find((a) => a.angleId === nextAngleId);
      if (!targetAngle) return;

      const liveT = primaryVideoRef.current?.currentTime ?? currentTime;
      const targetVideo = secondaryVideoRef.current;
      const targetDur =
        targetVideo &&
        Number.isFinite(targetVideo.duration) &&
        targetVideo.duration > 0
          ? targetVideo.duration
          : undefined;

      const nextT = computeAlignedAngleTime(
        liveT,
        activeAngle.metrics,
        targetAngle.metrics,
        targetDur,
      );

      if (targetVideo && Math.abs(targetVideo.currentTime - nextT) > 0.04) {
        targetVideo.currentTime = nextT;
      }
      if (targetDur !== undefined) {
        setDuration(targetDur);
      }

      setSelectedAngleId(nextAngleId);
      setCurrentTime(nextT);
      setIsCalibrating(false);

      if (isPlaying && targetVideo) {
        if (targetDur !== undefined && nextT >= targetDur) {
          targetVideo.pause();
          primaryVideoRef.current?.pause();
          setIsPlaying(false);
        } else if (targetVideo.paused) {
          void targetVideo.play().catch(() => setIsPlaying(false));
        }
      }
    },
    [activeLift, activeAngle, activeAngles, currentTime, isPlaying],
  );

  const handleToggleDual = useCallback(() => {
    if (activeAngles.length <= 1) return;
    const liveT = primaryVideoRef.current?.currentTime ?? currentTime;
    pendingSeekRef.current = liveT;
    setStageMode((prev) => (prev === "dual" ? "single" : "dual"));
  }, [activeAngles.length, currentTime]);

  const handleCycleSingleAngle = useCallback(() => {
    if (activeAngles.length <= 1 || !activeAngle) return;
    const idx = activeAngles.findIndex((a) => a.angleId === activeAngle.angleId);
    const nextIdx = idx < 0 ? 0 : (idx + 1) % activeAngles.length;
    handleSelectSingleAngle(activeAngles[nextIdx].angleId);
  }, [activeAngles, activeAngle, handleSelectSingleAngle]);

  const handleSelectCompare = useCallback(
    async (compareId: string | null) => {
      compareAbortRef.current?.abort();
      if (!compareId) {
        setState((prev) =>
          prev.status === "ready" ? { ...prev, compareLift: null } : prev,
        );
        return;
      }

      setCompareOpen(true);
      const cached = cacheRef.current.get(compareId);
      if (cached) {
        setState((prev) =>
          prev.status === "ready" ? { ...prev, compareLift: cached } : prev,
        );
        return;
      }

      const controller = new AbortController();
      compareAbortRef.current = controller;
      try {
        const detail = await fetchLiftDetail(compareId, controller.signal);
        cacheRef.current.set(detail.id, detail);
        setState((prev) =>
          prev.status === "ready" ? { ...prev, compareLift: detail } : prev,
        );
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
      }
    },
    [],
  );

  const handleToggleCompare = useCallback(() => {
    if (compareOpen && compareLift) {
      setCompareOpen(false);
      void handleSelectCompare(null);
      return;
    }

    const nextOpen = !compareOpen;
    setCompareOpen(nextOpen);
    if (nextOpen && !compareLift && activeLift) {
      const sameTypePeer = displayedLifts.find(
        (l) => l.id !== activeLift.id && l.liftType === activeLift.liftType,
      );
      const fallbackPeer = displayedLifts.find((l) => l.id !== activeLift.id);
      const pick = sameTypePeer ?? fallbackPeer;
      if (pick) {
        void handleSelectCompare(pick.id);
      }
    }
  }, [compareOpen, compareLift, activeLift, displayedLifts, handleSelectCompare]);

  const handleSeek = useCallback(
    (t: number) => {
      const v1 = primaryVideoRef.current;
      const clamped1 = Math.max(0, t);
      if (v1) {
        v1.currentTime = clamped1;
      }
      if (
        isDualActive &&
        activeAngle &&
        secondaryAngle &&
        secondaryVideoRef.current
      ) {
        const v2 = secondaryVideoRef.current;
        const dur2 =
          Number.isFinite(v2.duration) && v2.duration > 0
            ? v2.duration
            : undefined;
        v2.currentTime = computeAlignedAngleTime(
          clamped1,
          activeAngle.metrics,
          secondaryAngle.metrics,
          dur2,
        );
      }
      setCurrentTime(clamped1);
    },
    [isDualActive, activeAngle, secondaryAngle],
  );

  const handleTogglePlay = useCallback(() => {
    const v1 = primaryVideoRef.current;
    if (!v1) return;
    const v2 = isDualActive ? secondaryVideoRef.current : null;

    if (v1.paused) {
      if (
        loopWindow &&
        activeAngle &&
        (v1.currentTime < activeAngle.metrics.liftWindowStartSec ||
          v1.currentTime >= activeAngle.metrics.liftWindowEndSec)
      ) {
        v1.currentTime = activeAngle.metrics.liftWindowStartSec;
      }

      if (v2 && activeAngle && secondaryAngle) {
        const dur2 =
          Number.isFinite(v2.duration) && v2.duration > 0
            ? v2.duration
            : Number.POSITIVE_INFINITY;
        const expected2 = computeAlignedAngleTime(
          v1.currentTime,
          activeAngle.metrics,
          secondaryAngle.metrics,
        );
        v2.currentTime = Math.min(dur2, Math.max(0, expected2));
        v2.playbackRate = speed;
        if (expected2 >= 0 && expected2 < dur2) {
          void v2.play().catch(() => {});
        }
      }

      void v1.play().catch(() => {
        setIsPlaying(false);
      });
    } else {
      v1.pause();
      v2?.pause();
    }
  }, [loopWindow, activeAngle, secondaryAngle, isDualActive, speed]);

  const handleStepFrame = useCallback(
    (deltaFrames: number) => {
      const v1 = primaryVideoRef.current;
      const v2 = isDualActive ? secondaryVideoRef.current : null;
      const fps = Math.max(1, activeAngle?.calibration.fps ?? 30);
      const stepSec = 1 / fps;
      if (v1 && !v1.paused) {
        v1.pause();
      }
      if (v2 && !v2.paused) {
        v2.pause();
      }
      const baseT = v1 ? v1.currentTime : currentTime;
      const maxT = duration > 0 ? duration : baseT + 10;
      const nextT = Math.min(maxT, Math.max(0, baseT + deltaFrames * stepSec));
      if (v1) {
        v1.currentTime = nextT;
      }
      if (v2 && activeAngle && secondaryAngle) {
        const dur2 =
          Number.isFinite(v2.duration) && v2.duration > 0
            ? v2.duration
            : undefined;
        v2.currentTime = computeAlignedAngleTime(
          nextT,
          activeAngle.metrics,
          secondaryAngle.metrics,
          dur2,
        );
      }
      setCurrentTime(nextT);
    },
    [
      isDualActive,
      activeAngle,
      secondaryAngle,
      currentTime,
      duration,
    ],
  );

  const handleToggleCalibrate = useCallback(() => {
    setIsCalibrating((prev) => {
      const next = !prev;
      if (next) {
        if (primaryVideoRef.current && !primaryVideoRef.current.paused) {
          primaryVideoRef.current.pause();
        }
        if (secondaryVideoRef.current && !secondaryVideoRef.current.paused) {
          secondaryVideoRef.current.pause();
        }
      }
      return next;
    });
  }, []);

  const handleConfirmRetrack = useCallback(
    async (req: RetrackRequest) => {
      if (!activeLift) return;
      const prevLifts = lifts;
      const prevActive = activeLift;
      const prevCompare = compareLift;

      setState({
        status: "retracking",
        lifts: prevLifts,
        activeLift: prevActive,
        compareLift: prevCompare,
        seedFrame: req.seedFrame,
      });

      try {
        const updated = await retrackLift(prevActive.id, req);
        cacheRef.current.set(updated.id, updated);
        const updatedLifts = upsertLiftSummary(prevLifts, updated);
        const keepAngle = resolveActiveAngle(
          updated,
          req.angleId ?? activeAngle?.angleId ?? null,
        );
        setSelectedAngleId(keepAngle.angleId);
        setIsCalibrating(false);
        setState({
          status: "ready",
          lifts: updatedLifts,
          activeLift: updated,
          compareLift: prevCompare?.id === updated.id ? updated : prevCompare,
        });
      } catch (err) {
        setState({
          status: "error",
          message:
            err instanceof Error ? err.message : "Failed to retrack lift trajectory.",
          lifts: prevLifts,
          activeLift: prevActive,
          compareLift: prevCompare,
        });
      }
    },
    [activeLift, activeAngle?.angleId, lifts, compareLift],
  );

  const handleUpload = useCallback(
    async (payload: UploadLiftPayload) => {
      const prevLifts = lifts;
      const prevActive = activeLift;
      const prevCompare = compareLift;

      setUploadError(null);
      setState({
        status: "uploading",
        lifts: prevLifts,
        activeLift: prevActive,
        compareLift: prevCompare,
        fileName: payload.file.name,
      });

      try {
        const created = await uploadLiftClip(payload);
        cacheRef.current.set(created.id, created);
        const updatedLifts = upsertLiftSummary(prevLifts, created);

        const createdAngles = resolveLiftAngles(created);
        let chosenAngle = resolveActiveAngle(created, null);
        if (payload.attachToLiftId && createdAngles.length > 0) {
          const desiredLabel = payload.angleLabel?.trim().toLowerCase();
          const matchedByLabel = desiredLabel
            ? [...createdAngles]
                .reverse()
                .find((a) => a.angleLabel.trim().toLowerCase() === desiredLabel)
            : undefined;
          chosenAngle =
            matchedByLabel ?? createdAngles[createdAngles.length - 1];
        }

        const initialTime = Math.max(
          0,
          chosenAngle.metrics.liftWindowStartSec - 0.1,
        );
        setSelectedAngleId(chosenAngle.angleId);
        pendingSeekRef.current = initialTime;
        setCurrentTime(initialTime);
        setIsPlaying(false);
        setIsCalibrating(false);

        setUploadOpen(false);
        setUploadResetTick((n) => n + 1);
        setBackendHealthy(true);
        setState({
          status: "ready",
          lifts: updatedLifts,
          activeLift: created,
          compareLift: prevCompare?.id === created.id ? created : prevCompare,
        });
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Upload and tracking failed.";
        setUploadError(msg);
        if (prevActive) {
          setState({
            status: "ready",
            lifts: prevLifts,
            activeLift: prevActive,
            compareLift: prevCompare,
          });
        } else if (prevLifts.length === 0) {
          setState({
            status: "empty",
            lifts: [],
            activeLift: null,
            compareLift: null,
          });
        } else {
          setState({
            status: "error",
            message: msg,
            lifts: prevLifts,
            activeLift: null,
            compareLift: null,
          });
        }
      }
    },
    [lifts, activeLift, compareLift],
  );

  const handleDeleteLift = useCallback(
    async (id: string) => {
      if (isDeleting) return;
      const prevLifts = lifts;
      const prevActive = activeLift;
      const prevCompare = compareLift;

      primaryVideoRef.current?.pause();
      secondaryVideoRef.current?.pause();
      setIsPlaying(false);
      setIsDeleting(true);

      try {
        await deleteLift(id);
        cacheRef.current.delete(id);

        const remainingLifts = prevLifts.filter((item) => item.id !== id);
        const nextCompare = prevCompare?.id === id ? null : prevCompare;

        if (remainingLifts.length === 0) {
          setSelectedAngleId(null);
          setIsCalibrating(false);
          setCompareOpen(false);
          setCurrentTime(0);
          setDuration(0);
          setState({
            status: "empty",
            lifts: [],
            activeLift: null,
            compareLift: null,
          });
          return;
        }

        const currIdx = displayedLifts.findIndex((item) => item.id === id);
        const remainingDisplayed = displayedLifts.filter((item) => item.id !== id);
        const nextPick =
          remainingDisplayed[
            Math.min(Math.max(0, currIdx), remainingDisplayed.length - 1)
          ] ?? remainingLifts[0];

        if (remainingLifts.length <= 1) {
          setCompareOpen(false);
        }

        await loadDetail(nextPick.id, remainingLifts, nextCompare);
      } catch (err) {
        setState({
          status: "error",
          message:
            err instanceof Error ? err.message : "Failed to remove lift.",
          lifts: prevLifts,
          activeLift: prevActive,
          compareLift: prevCompare,
        });
      } finally {
        setIsDeleting(false);
      }
    },
    [isDeleting, lifts, activeLift, compareLift, displayedLifts, loadDetail],
  );

  // Instant 0ms Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (uploadOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        if (mobileDrawerOpen) {
          e.preventDefault();
          setMobileDrawerOpen(false);
          return;
        }
        if (isCalibrating) {
          e.preventDefault();
          setIsCalibrating(false);
        }
        return;
      }

      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        const chosen = displayedLifts[idx];
        if (chosen) {
          e.preventDefault();
          handleSelectAttempt(chosen.id);
        }
        return;
      }

      if (e.key === "j" || e.key === "ArrowDown") {
        if (displayedLifts.length === 0) return;
        e.preventDefault();
        const currIdx = displayedLifts.findIndex((l) => l.id === activeLift?.id);
        const nextIdx = currIdx < 0 ? 0 : (currIdx + 1) % displayedLifts.length;
        handleSelectAttempt(displayedLifts[nextIdx].id);
        return;
      }

      if (e.key === "k" || e.key === "ArrowUp") {
        if (displayedLifts.length === 0) return;
        e.preventDefault();
        const currIdx = displayedLifts.findIndex((l) => l.id === activeLift?.id);
        const prevIdx =
          currIdx <= 0 ? displayedLifts.length - 1 : currIdx - 1;
        handleSelectAttempt(displayedLifts[prevIdx].id);
        return;
      }

      if (!activeLift) return;

      if (e.key === " ") {
        e.preventDefault();
        handleTogglePlay();
        return;
      }

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleStepFrame(-1);
        return;
      }

      if (e.key === "ArrowRight") {
        e.preventDefault();
        handleStepFrame(1);
        return;
      }

      if (e.key === "a") {
        if (activeAngles.length > 1) {
          e.preventDefault();
          handleCycleSingleAngle();
        }
        return;
      }

      if (e.key === "d") {
        if (activeAngles.length > 1) {
          e.preventDefault();
          handleToggleDual();
        }
        return;
      }

      if (e.key === "c") {
        e.preventDefault();
        handleToggleCompare();
        return;
      }

      if (e.key === "K") {
        e.preventDefault();
        handleToggleCalibrate();
        return;
      }

      if (e.key === "l") {
        e.preventDefault();
        setLoopWindow((v) => !v);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    uploadOpen,
    mobileDrawerOpen,
    isCalibrating,
    displayedLifts,
    activeLift,
    activeAngles.length,
    handleSelectAttempt,
    handleTogglePlay,
    handleStepFrame,
    handleCycleSingleAngle,
    handleToggleDual,
    handleToggleCompare,
    handleToggleCalibrate,
  ]);

  const dismissBanner = () => {
    setState((prev) => {
      if (prev.status === "error" && prev.activeLift) {
        return {
          status: "ready",
          lifts: prev.lifts,
          activeLift: prev.activeLift,
          compareLift: prev.compareLift,
        };
      }
      return prev;
    });
  };

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden bg-[#09090B] text-zinc-100 flex flex-col">
      {/* Maximum 1 Compact Inline Error Strip if an error occurs while viewing an active lift */}
      {state.status === "error" && activeLift && (
        <div
          role="alert"
          className="px-3.5 py-1.5 bg-[#18181B] border-b border-[#EF4444]/40 flex items-center justify-between gap-3 text-xs shrink-0"
        >
          <div className="flex items-center gap-2 text-zinc-200 min-w-0">
            <AlertCircle className="w-3.5 h-3.5 text-[#EF4444] shrink-0" strokeWidth={1.6} />
            <span className="truncate">{state.message}</span>
          </div>
          <button
            type="button"
            onClick={dismissBanner}
            className="text-[11px] text-zinc-400 hover:text-zinc-100 shrink-0 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        {!railCollapsed && (
          <AttemptRail
            lifts={lifts}
            viewMode={railView}
            activeId={activeLift?.id ?? null}
            compareId={compareLift?.id ?? null}
            backendHealthy={backendHealthy}
            unitSystem={unitSystem}
            velocityUnit={velocityUnit}
            onChangeViewMode={setRailView}
            onChangeUnitSystem={handleChangeUnitSystem}
            onChangeVelocityUnit={handleChangeVelocityUnit}
            onSelect={handleSelectAttempt}
            onOpenUpload={() => {
              setUploadError(null);
              setUploadOpen(true);
            }}
            onCollapse={() => setRailCollapsed(true)}
          />
        )}

        {activeLift && activeAngle && effectiveLift ? (
          <>
            <VideoStage
              lift={activeLift}
              activeAngle={activeAngle}
              stageMode={stageMode}
              primaryVideoRef={primaryVideoRef}
              secondaryVideoRef={secondaryVideoRef}
              pendingSeekRef={pendingSeekRef}
              isPlaying={isPlaying}
              currentTime={currentTime}
              duration={duration}
              speed={speed}
              loopWindow={loopWindow}
              overlays={overlays}
              isCalibrating={isCalibrating}
              isRetracking={state.status === "retracking"}
              railCollapsed={railCollapsed}
              liftCount={displayedLifts.length}
              compareActive={compareOpen || Boolean(compareLift)}
              unitSystem={unitSystem}
              velocityUnit={velocityUnit}
              defaultPlateDiameterMm={studioConfig.plateDiameterMm}
              onExpandRail={() => setRailCollapsed(false)}
              onOpenMobileDrawer={() => setMobileDrawerOpen(true)}
              onStepLift={handleStepLift}
              onSelectSingleAngle={handleSelectSingleAngle}
              onSelectDualPrimary={handleSelectDualPrimary}
              onToggleDual={handleToggleDual}
              onTogglePlay={handleTogglePlay}
              onStepFrame={handleStepFrame}
              onSeek={handleSeek}
              onSetSpeed={setSpeed}
              onToggleLoopWindow={() => setLoopWindow((v) => !v)}
              onToggleOverlay={(key) =>
                setOverlays((prev) => ({ ...prev, [key]: !prev[key] }))
              }
              onToggleCalibrate={handleToggleCalibrate}
              onToggleCompare={handleToggleCompare}
              onConfirmRetrack={handleConfirmRetrack}
              onTimeSync={setCurrentTime}
              onDurationSync={setDuration}
              onPlayingSync={setIsPlaying}
            />

            <TelemetryDeck
              lift={effectiveLift}
              lifts={displayedLifts}
              activeAngleLabel={
                activeAngles.length > 1 ? activeAngle.angleLabel : null
              }
              compareLift={compareLift}
              compareOpen={compareOpen}
              currentTime={currentTime}
              unitSystem={unitSystem}
              velocityUnit={velocityUnit}
              isDeleting={isDeleting}
              onSeek={handleSeek}
              onToggleCompare={handleToggleCompare}
              onSelectCompare={(id) => {
                void handleSelectCompare(id);
              }}
              onDeleteLift={handleDeleteLift}
            />
          </>
        ) : (
          <main className="flex-1 min-w-0 flex flex-col bg-[#09090B] lg:h-full">
            <header className="h-11 px-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0 bg-[#111113]/60">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileDrawerOpen(true)}
                  title="Open attempt list"
                  aria-label="Open attempt list"
                  className="lg:hidden inline-flex items-center gap-1 h-7 px-2 rounded bg-[#18181B] border border-white/[0.08] text-[11px] font-medium text-zinc-200 hover:text-white cursor-pointer"
                >
                  <PanelLeftOpen className="w-3.5 h-3.5 text-zinc-400" strokeWidth={1.5} />
                  <span>Lifts</span>
                </button>
                {railCollapsed && (
                  <button
                    type="button"
                    onClick={() => setRailCollapsed(false)}
                    title="Show attempt rail"
                    aria-label="Show attempt rail"
                    className="hidden lg:inline-flex items-center justify-center w-6 h-6 rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] cursor-pointer"
                  >
                    <PanelLeftOpen className="w-3.5 h-3.5" strokeWidth={1.5} />
                  </button>
                )}
                <span className="text-[13px] font-medium text-zinc-400 truncate">
                  {state.status === "empty"
                    ? "Studio Ready"
                    : state.status === "error"
                      ? "Tracker Connection"
                      : "Lift Vision"}
                </span>
              </div>
              {state.status === "empty" && (
                <span className="text-[11px] font-mono tabular-nums text-zinc-500">
                  0 lifts
                </span>
              )}
            </header>

            <div className="flex-1 flex items-center justify-center p-6">
              {state.status === "loading" || state.status === "idle" ? (
                <div className="w-full max-w-sm space-y-3 text-center">
                  <div className="h-3 w-32 mx-auto rounded bg-zinc-800/80" />
                  <div className="h-2.5 w-48 mx-auto rounded bg-zinc-900" />
                  <p className="text-xs text-zinc-500">Loading lift telemetry...</p>
                </div>
              ) : state.status === "empty" ? (
                <div className="w-full max-w-md border border-white/[0.08] bg-[#111113] rounded-lg p-5 space-y-3">
                  <h2 className="text-[14px] font-semibold text-zinc-100 tracking-tight">
                    No lifts indexed yet
                  </h2>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Upload a side-view squat, bench, or deadlift clip to track
                    calibrated bar path and velocity, or batch-import a folder
                    with{" "}
                    <code className="font-mono text-zinc-300">
                      ingest_folder.py
                    </code>
                    .
                  </p>
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setUploadError(null);
                        setUploadOpen(true);
                      }}
                      className="h-8 px-3.5 rounded text-xs font-medium bg-zinc-100 text-zinc-950 hover:bg-white active:scale-[0.98] inline-flex items-center gap-1.5 transition-colors duration-100 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" strokeWidth={1.6} />
                      <span>Upload clip</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="w-full max-w-md border border-white/[0.08] bg-[#111113] rounded-lg p-5 space-y-3">
                  <div className="flex items-center gap-2 text-zinc-100 text-[13px] font-semibold">
                    <AlertCircle className="w-4 h-4 text-[#EF4444]" strokeWidth={1.6} />
                    <span>Tracker Studio Standby</span>
                  </div>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    {state.status === "error"
                      ? state.message
                      : "Select an attempt or upload a video clip to begin analysis."}
                  </p>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void initializeStudio()}
                      className="h-8 px-3 rounded text-xs font-medium bg-zinc-100 text-zinc-950 hover:bg-white inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" strokeWidth={1.6} />
                      <span>Retry Connection</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setUploadError(null);
                        setUploadOpen(true);
                      }}
                      className="h-8 px-3 rounded text-xs font-medium bg-[#18181B] text-zinc-200 border border-white/[0.10] hover:bg-zinc-800 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" strokeWidth={1.6} />
                      <span>Upload clip</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </main>
        )}
      </div>

      {mobileDrawerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Attempt list drawer"
          className="fixed inset-0 z-40 lg:hidden flex"
        >
          <div className="relative z-10 h-full animate-modal-enter">
            <AttemptRail
              variant="drawer"
              lifts={lifts}
              viewMode={railView}
              activeId={activeLift?.id ?? null}
              compareId={compareLift?.id ?? null}
              backendHealthy={backendHealthy}
              unitSystem={unitSystem}
              velocityUnit={velocityUnit}
              onChangeViewMode={setRailView}
              onChangeUnitSystem={handleChangeUnitSystem}
              onChangeVelocityUnit={handleChangeVelocityUnit}
              onSelect={handleSelectAttempt}
              onOpenUpload={() => {
                setMobileDrawerOpen(false);
                setUploadError(null);
                setUploadOpen(true);
              }}
              onCollapse={() => setMobileDrawerOpen(false)}
            />
          </div>
          <button
            type="button"
            aria-label="Close attempt list"
            onClick={() => setMobileDrawerOpen(false)}
            className="flex-1 bg-black/70 cursor-pointer"
          />
        </div>
      )}

      <UploadModal
        isOpen={uploadOpen}
        isSubmitting={state.status === "uploading"}
        errorMessage={uploadError}
        lifts={displayedLifts}
        unitSystem={unitSystem}
        resetSignal={uploadResetTick}
        onClose={() => setUploadOpen(false)}
        onSubmit={handleUpload}
      />
    </div>
  );
}

export default App;
