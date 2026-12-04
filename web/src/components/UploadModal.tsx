import { useEffect, useState } from "react";
import type { DragEvent, FormEvent } from "react";
import { Upload, X } from "lucide-react";
import type {
  LiftSummary,
  LiftType,
  UnitSystem,
  UploadLiftPayload,
} from "../types/lift";
import {
  formatLoad,
  formatWeightValue,
  lbToKg,
  weightUnitLabel,
} from "../utils/format";
import { useFocusTrap } from "./useFocusTrap";

interface UploadModalProps {
  isOpen: boolean;
  isSubmitting: boolean;
  errorMessage: string | null;
  lifts: LiftSummary[];
  unitSystem: UnitSystem;
  resetSignal: number;
  onClose: () => void;
  onSubmit: (payload: UploadLiftPayload) => Promise<void>;
}

const LIFT_TYPES: Array<{ value: LiftType; label: string }> = [
  { value: "squat", label: "Squat" },
  { value: "bench", label: "Bench" },
  { value: "deadlift", label: "Deadlift" },
];

export function UploadModal({
  isOpen,
  isSubmitting,
  errorMessage,
  lifts,
  unitSystem,
  resetSignal,
  onClose,
  onSubmit,
}: UploadModalProps) {
  const containerRef = useFocusTrap(isOpen);
  const [file, setFile] = useState<File | null>(null);
  const [attachToLiftId, setAttachToLiftId] = useState("");
  const [angleLabel, setAngleLabel] = useState("");
  const [label, setLabel] = useState("");
  const [liftType, setLiftType] = useState<LiftType>("squat");
  const [loadInput, setLoadInput] = useState("");
  const [rpe, setRpe] = useState("");
  const [sessionDate, setSessionDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [isDragging, setIsDragging] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (resetSignal === 0) return;
    setFile(null);
    setAttachToLiftId("");
    setAngleLabel("");
    setLabel("");
    setLoadInput("");
    setRpe("");
    setValidationError(null);
  }, [resetSignal]);

  if (!isOpen) return null;

  const attachedTarget = attachToLiftId
    ? lifts.find((item) => item.id === attachToLiftId) ?? null
    : null;

  const handleAttachTargetChange = (nextId: string) => {
    setAttachToLiftId(nextId);
    setValidationError(null);
    if (!nextId) {
      return;
    }
    const target = lifts.find((item) => item.id === nextId);
    if (target) {
      setLiftType(target.liftType);
      setLabel(target.label);
      setSessionDate(target.sessionDate);
      setLoadInput(
        target.loadKg !== null && target.loadKg !== undefined
          ? formatWeightValue(target.loadKg, unitSystem)
          : "",
      );
      setRpe(
        target.rpe !== null && target.rpe !== undefined ? String(target.rpe) : "",
      );
      if (!angleLabel.trim()) {
        setAngleLabel("Phone");
      }
    }
  };

  const handleFile = (candidate: File | undefined) => {
    if (!candidate) return;
    setFile(candidate);
    setValidationError(null);
    if (!attachToLiftId && !label.trim()) {
      const stem = candidate.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ");
      setLabel(stem.slice(0, 40));
    }
  };

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setIsDragging(false);
    handleFile(e.dataTransfer.files?.[0]);
  };

  const handleFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) {
      setValidationError("Select a video file (.mov or .mp4) before uploading.");
      return;
    }

    if (attachedTarget) {
      const trimmedAngle = angleLabel.trim();
      if (!trimmedAngle) {
        setValidationError("Enter an angle label such as Phone or Side Cam.");
        return;
      }
      setValidationError(null);
      await onSubmit({
        file,
        label: attachedTarget.label,
        liftType: attachedTarget.liftType,
        loadKg: attachedTarget.loadKg ?? undefined,
        rpe: attachedTarget.rpe ?? undefined,
        sessionDate: attachedTarget.sessionDate,
        attachToLiftId: attachedTarget.id,
        angleLabel: trimmedAngle,
      });
      return;
    }

    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setValidationError("Enter an attempt label such as Squat 3.");
      return;
    }

    const parsedLoad = loadInput.trim() ? Number(loadInput) : undefined;
    if (parsedLoad !== undefined && (!Number.isFinite(parsedLoad) || parsedLoad <= 0)) {
      setValidationError(
        `Load must be a positive number in ${unitSystem === "imperial" ? "pounds" : "kilograms"}.`,
      );
      return;
    }

    const loadKgValue =
      parsedLoad === undefined
        ? undefined
        : unitSystem === "imperial"
          ? lbToKg(parsedLoad)
          : parsedLoad;

    const parsedRpe = rpe.trim() ? Number(rpe) : undefined;
    if (
      parsedRpe !== undefined &&
      (!Number.isFinite(parsedRpe) || parsedRpe < 5 || parsedRpe > 10)
    ) {
      setValidationError("RPE must be between 5.0 and 10.0.");
      return;
    }

    setValidationError(null);
    await onSubmit({
      file,
      label: trimmedLabel,
      liftType,
      loadKg: loadKgValue,
      rpe: parsedRpe,
      sessionDate: sessionDate.trim() || undefined,
      angleLabel: angleLabel.trim() || undefined,
    });
  };

  const displayedError = validationError || errorMessage;
  const weightUnit = weightUnitLabel(unitSystem);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !isSubmitting) {
          onClose();
        }
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="upload-dialog-title"
        className="w-full max-w-[440px] bg-[#111113] border border-white/[0.10] rounded-lg shadow-2xl animate-modal-enter overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
          <h2 id="upload-dialog-title" className="text-[13px] font-semibold text-zinc-100">
            Upload Lift Clip
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close upload dialog"
            className="w-6 h-6 inline-flex items-center justify-center rounded text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] disabled:opacity-40 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.6} />
          </button>
        </div>

        <form onSubmit={handleFormSubmit} className="p-4 space-y-3.5">
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            className={`block border border-dashed rounded-md px-4 py-5 text-center cursor-pointer transition-colors duration-100 ${
              isDragging
                ? "border-zinc-400 bg-[#18181B]"
                : "border-white/[0.14] bg-[#09090B]/60 hover:border-white/[0.24]"
            }`}
          >
            <input
              type="file"
              accept="video/*,.mov,.mp4,.m4v"
              className="sr-only"
              onChange={(e) => handleFile(e.target.files?.[0])}
              disabled={isSubmitting}
            />
            <Upload className="w-4 h-4 mx-auto mb-1.5 text-zinc-400" strokeWidth={1.5} />
            {file ? (
              <div className="text-xs text-zinc-100 font-medium truncate">
                {file.name}
                <span className="text-zinc-500 font-mono tabular-nums ml-2">
                  ({(file.size / (1024 * 1024)).toFixed(1)} MB)
                </span>
              </div>
            ) : (
              <div className="text-xs text-zinc-400">
                Drop .mov or .mp4 clip here, or click to browse
              </div>
            )}
          </label>

          {/* Multi-angle target selector + Angle label */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="sm:col-span-2">
              <label
                htmlFor="upload-attach-lift"
                className="block text-[11px] font-medium text-zinc-400 mb-1"
              >
                Attach as angle to existing lift
              </label>
              <select
                id="upload-attach-lift"
                value={attachToLiftId}
                onChange={(e) => handleAttachTargetChange(e.target.value)}
                disabled={isSubmitting}
                className="w-full h-8 px-2 rounded bg-[#09090B] border border-white/[0.10] text-xs text-zinc-100 focus:outline-none focus:border-zinc-500 cursor-pointer"
              >
                <option value="">New standalone lift</option>
                {lifts.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label} · {item.sessionDate}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="upload-angle-label"
                className="block text-[11px] font-medium text-zinc-400 mb-1"
              >
                Angle Label
              </label>
              <input
                id="upload-angle-label"
                type="text"
                value={angleLabel}
                onChange={(e) => setAngleLabel(e.target.value)}
                placeholder={attachedTarget ? "Phone" : "Meet Cam"}
                disabled={isSubmitting}
                className="w-full h-8 px-2.5 rounded bg-[#09090B] border border-white/[0.10] text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
              />
            </div>
          </div>

          {attachedTarget ? (
            <div className="px-3 py-2 rounded bg-[#09090B] border border-white/[0.08] text-[11px] text-zinc-400 flex items-center justify-between gap-2">
              <span className="truncate text-zinc-200 font-medium">
                {attachedTarget.label}
              </span>
              <span className="font-mono tabular-nums text-zinc-500 shrink-0">
                {formatLoad(attachedTarget.loadKg, unitSystem)} · {attachedTarget.sessionDate}
              </span>
            </div>
          ) : (
            <>
              <div>
                <span className="block text-[11px] font-medium text-zinc-400 mb-1.5">
                  Lift Type
                </span>
                <div className="grid grid-cols-3 gap-1 p-1 bg-[#09090B] border border-white/[0.08] rounded-md">
                  {LIFT_TYPES.map((item) => {
                    const active = liftType === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => setLiftType(item.value)}
                        className={`py-1.5 rounded text-xs font-medium cursor-pointer transition-colors duration-100 ${
                          active
                            ? "bg-[#18181B] text-zinc-100 border border-white/[0.10]"
                            : "text-zinc-500 hover:text-zinc-300 border border-transparent"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label htmlFor="upload-label" className="block text-[11px] font-medium text-zinc-400 mb-1">
                  Attempt Label
                </label>
                <input
                  id="upload-label"
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Squat 3"
                  disabled={isSubmitting}
                  className="w-full h-8 px-2.5 rounded bg-[#09090B] border border-white/[0.10] text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                />
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label htmlFor="upload-load" className="block text-[11px] font-medium text-zinc-400 mb-1">
                    Load ({weightUnit})
                  </label>
                  <input
                    id="upload-load"
                    type="number"
                    step="0.5"
                    min="0"
                    value={loadInput}
                    onChange={(e) => setLoadInput(e.target.value)}
                    placeholder={unitSystem === "imperial" ? "475" : "215"}
                    disabled={isSubmitting}
                    className="w-full h-8 px-2.5 rounded bg-[#09090B] border border-white/[0.10] text-xs font-mono tabular-nums text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                  />
                </div>

                <div>
                  <label htmlFor="upload-rpe" className="block text-[11px] font-medium text-zinc-400 mb-1">
                    RPE
                  </label>
                  <input
                    id="upload-rpe"
                    type="number"
                    step="0.5"
                    min="5"
                    max="10"
                    value={rpe}
                    onChange={(e) => setRpe(e.target.value)}
                    placeholder="8.5"
                    disabled={isSubmitting}
                    className="w-full h-8 px-2.5 rounded bg-[#09090B] border border-white/[0.10] text-xs font-mono tabular-nums text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-500"
                  />
                </div>

                <div>
                  <label htmlFor="upload-date" className="block text-[11px] font-medium text-zinc-400 mb-1">
                    Session Date
                  </label>
                  <input
                    id="upload-date"
                    type="date"
                    value={sessionDate}
                    onChange={(e) => setSessionDate(e.target.value)}
                    disabled={isSubmitting}
                    className="w-full h-8 px-2 rounded bg-[#09090B] border border-white/[0.10] text-[11px] font-mono tabular-nums text-zinc-100 focus:outline-none focus:border-zinc-500"
                  />
                </div>
              </div>
            </>
          )}

          {displayedError && (
            <div
              role="alert"
              className="px-2.5 py-2 rounded border border-[#EF4444]/40 bg-[#18181B] text-[11px] text-zinc-200"
            >
              {displayedError}
            </div>
          )}

          <div className="pt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              className="h-8 px-3 rounded text-xs font-medium text-zinc-400 hover:text-zinc-100 hover:bg-[#18181B] disabled:opacity-40 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="h-8 px-3.5 rounded text-xs font-medium bg-zinc-100 text-zinc-950 hover:bg-white active:scale-[0.98] disabled:opacity-50 transition-colors duration-100 cursor-pointer"
            >
              {isSubmitting
                ? "Transcoding & Tracking..."
                : attachedTarget
                  ? "Attach & Analyze Angle"
                  : "Analyze Clip"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
