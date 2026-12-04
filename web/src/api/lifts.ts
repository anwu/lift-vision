import type {
  DeleteLiftResponse,
  HealthResponse,
  LiftAnalysis,
  LiftSummary,
  RetrackRequest,
  StudioConfig,
  UploadLiftPayload,
} from "../types/lift";

export const DEFAULT_STUDIO_CONFIG: StudioConfig = {
  unitSystem: "metric",
  velocityUnit: "m/s",
  plateDiameterMm: 450,
  maxUploadMb: 250,
};

async function parseErrorMessage(response: Response): Promise<string> {
  const fallback = `Request failed (${response.status})`;
  try {
    const text = await response.text();
    if (!text) return fallback;
    try {
      const json = JSON.parse(text) as { detail?: string; message?: string; error?: string };
      return json.detail || json.message || json.error || fallback;
    } catch {
      return text.slice(0, 180);
    }
  } catch {
    return fallback;
  }
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch("/api/health", { signal });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as HealthResponse;
}

export async function fetchConfig(signal?: AbortSignal): Promise<StudioConfig> {
  const res = await fetch("/api/config", { signal });
  if (res.status === 404) {
    return { ...DEFAULT_STUDIO_CONFIG };
  }
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  const raw = (await res.json()) as Partial<StudioConfig>;
  return {
    unitSystem: raw.unitSystem === "imperial" ? "imperial" : "metric",
    velocityUnit: raw.velocityUnit === "ft/s" ? "ft/s" : "m/s",
    plateDiameterMm:
      typeof raw.plateDiameterMm === "number" &&
      Number.isFinite(raw.plateDiameterMm) &&
      raw.plateDiameterMm > 0
        ? raw.plateDiameterMm
        : DEFAULT_STUDIO_CONFIG.plateDiameterMm,
    maxUploadMb:
      typeof raw.maxUploadMb === "number" &&
      Number.isFinite(raw.maxUploadMb) &&
      raw.maxUploadMb > 0
        ? raw.maxUploadMb
        : DEFAULT_STUDIO_CONFIG.maxUploadMb,
  };
}

export async function fetchLifts(signal?: AbortSignal): Promise<LiftSummary[]> {
  const res = await fetch("/api/lifts", { signal });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as LiftSummary[];
}

export async function fetchLiftDetail(id: string, signal?: AbortSignal): Promise<LiftAnalysis> {
  const res = await fetch(`/api/lifts/${encodeURIComponent(id)}`, { signal });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as LiftAnalysis;
}

export async function deleteLift(
  id: string,
  signal?: AbortSignal,
): Promise<DeleteLiftResponse> {
  const res = await fetch(`/api/lifts/${encodeURIComponent(id)}`, {
    method: "DELETE",
    signal,
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as DeleteLiftResponse;
}

export async function retrackLift(
  id: string,
  payload: RetrackRequest,
  signal?: AbortSignal,
): Promise<LiftAnalysis> {
  const res = await fetch(`/api/lifts/${encodeURIComponent(id)}/retrack`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as LiftAnalysis;
}

export async function uploadLiftClip(
  payload: UploadLiftPayload,
  signal?: AbortSignal,
): Promise<LiftAnalysis> {
  const formData = new FormData();
  formData.append("file", payload.file);
  formData.append("label", payload.label);
  formData.append("liftType", payload.liftType);
  if (payload.loadKg !== undefined && Number.isFinite(payload.loadKg)) {
    formData.append("loadKg", String(payload.loadKg));
  }
  if (payload.rpe !== undefined && Number.isFinite(payload.rpe)) {
    formData.append("rpe", String(payload.rpe));
  }
  if (payload.sessionDate) {
    formData.append("sessionDate", payload.sessionDate);
  }
  if (payload.attachToLiftId) {
    formData.append("attachToLiftId", payload.attachToLiftId);
  }
  if (payload.angleLabel) {
    formData.append("angleLabel", payload.angleLabel);
  }

  const res = await fetch("/api/upload", {
    method: "POST",
    body: formData,
    signal,
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res));
  }
  return (await res.json()) as LiftAnalysis;
}
