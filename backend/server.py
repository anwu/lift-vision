"""FastAPI server for Lift Vision (`apps/lift-vision`)."""
from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import uuid
from datetime import date
from pathlib import Path
from typing import Iterator, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse

from .config import APP_ROOT, get_settings
from .cv_engine import analyze_lift_auto, retrack_lift_manual, transcode_to_proxy
from .models import (
    AttemptOutcome,
    CameraAngle,
    DeleteResponse,
    HealthResponse,
    LiftAnalysis,
    LiftSummary,
    LiftType,
    RetrackRequest,
    StudioConfig,
)

logger = logging.getLogger("lift_vision.server")

ALLOWED_VIDEO_EXTENSIONS = frozenset({".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"})
UPLOAD_CHUNK_BYTES = 1024 * 1024

settings = get_settings()
DATA_DIR = settings.data_dir
PROXIES_DIR = DATA_DIR / "proxies"
ANALYSES_DIR = DATA_DIR / "analyses"

PROXIES_DIR.mkdir(parents=True, exist_ok=True)
ANALYSES_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Lift Vision CV Backend", version="1.2.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Accept-Ranges", "Content-Length"],
)


def _analysis_path(lift_id: str) -> Path:
    safe_id = Path(lift_id).name
    if safe_id != lift_id or not re.fullmatch(r"[A-Za-z0-9_.-]+", lift_id):
        raise HTTPException(status_code=400, detail="Invalid lift id")
    analyses_root = ANALYSES_DIR.resolve()
    candidate = (ANALYSES_DIR / f"{safe_id}.json").resolve()
    if not candidate.is_relative_to(analyses_root):
        raise HTTPException(status_code=400, detail="Invalid lift id")
    return candidate


def _resolve_proxy_path(filename: str) -> Path:
    safe_name = Path(filename).name
    if safe_name != filename or not safe_name.endswith(".mp4") or not re.fullmatch(r"[A-Za-z0-9_.-]+", safe_name):
        raise HTTPException(status_code=400, detail="Invalid media filename")
    proxies_root = PROXIES_DIR.resolve()
    candidate = (PROXIES_DIR / safe_name).resolve()
    if not candidate.is_relative_to(proxies_root):
        raise HTTPException(status_code=400, detail="Invalid media filename")
    return candidate


def _load_analysis(lift_id: str) -> LiftAnalysis:
    path = _analysis_path(lift_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Lift not found")
    analysis = LiftAnalysis.model_validate_json(path.read_text(encoding="utf-8"))
    analysis.angleCount = len(analysis.angles) if analysis.angles else 1
    return analysis


def _save_analysis(analysis: LiftAnalysis) -> None:
    path = _analysis_path(analysis.id)
    path.write_text(analysis.model_dump_json(indent=2), encoding="utf-8")


def _sort_key(summary: LiftSummary) -> tuple[str, int, int, str]:
    type_order = {"squat": 0, "bench": 1, "deadlift": 2}
    return (
        summary.sessionDate,
        type_order.get(summary.liftType, 9),
        summary.attemptNum or 99,
        summary.id,
    )


def _parse_optional_float(val: Optional[str]) -> Optional[float]:
    if val is None or not val.strip():
        return None
    try:
        return float(val.strip())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid numeric field value") from exc


def _parse_optional_int(val: Optional[str]) -> Optional[int]:
    if val is None or not val.strip():
        return None
    try:
        return int(val.strip())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Invalid integer field value") from exc


def _make_upload_id(label: str, session_date: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9]+", "_", label.strip()).strip("_") or "lift"
    date_tag = re.sub(r"[^0-9]", "", session_date)[:8]
    candidate = f"{date_tag}_{slug}" if date_tag else slug
    if not (ANALYSES_DIR / f"{candidate}.json").exists() and not (PROXIES_DIR / f"{candidate}.mp4").exists():
        return candidate
    return f"{candidate}_{uuid.uuid4().hex[:6]}"


def _save_upload_temp(upload: UploadFile, max_upload_mb: int, suffix: str) -> Path:
    max_bytes = max_upload_mb * 1024 * 1024
    fd, tmp_name = tempfile.mkstemp(suffix=suffix)
    tmp_path = Path(tmp_name)
    written = 0
    try:
        with os.fdopen(fd, "wb") as out:
            while True:
                chunk = upload.file.read(UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                written += len(chunk)
                if written > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Upload exceeds maximum allowed size of {max_upload_mb} MB",
                    )
                out.write(chunk)
        return tmp_path
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _collect_referenced_media() -> set[str]:
    referenced: set[str] = set()
    for path in ANALYSES_DIR.glob("*.json"):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            logger.warning("Skipping unreadable analysis JSON %s while scanning references", path.name)
            continue
        vurl = data.get("videoUrl")
        if isinstance(vurl, str) and vurl:
            referenced.add(Path(vurl).name)
        for ang in data.get("angles") or []:
            if isinstance(ang, dict):
                aurl = ang.get("videoUrl")
                if isinstance(aurl, str) and aurl:
                    referenced.add(Path(aurl).name)
    return referenced


@app.get("/api/health", response_model=HealthResponse)
def health() -> HealthResponse:
    lift_count = len(list(ANALYSES_DIR.glob("*.json")))
    return HealthResponse(status="ok", liftCount=lift_count)


@app.get("/api/config", response_model=StudioConfig)
def get_config() -> StudioConfig:
    cur = get_settings()
    return StudioConfig(
        unitSystem=cur.unit_system,
        velocityUnit=cur.velocity_unit,
        plateDiameterMm=cur.plate_diameter_mm,
        maxUploadMb=cur.max_upload_mb,
    )


@app.get("/api/lifts", response_model=list[LiftSummary])
def list_lifts() -> list[LiftSummary]:
    summaries: list[LiftSummary] = []
    for path in ANALYSES_DIR.glob("*.json"):
        data = json.loads(path.read_text(encoding="utf-8"))
        summary = LiftSummary.model_validate(data)
        angles = data.get("angles")
        summary.angleCount = len(angles) if angles else 1
        summaries.append(summary)
    summaries.sort(key=_sort_key)
    return summaries


@app.get("/api/lifts/{lift_id}", response_model=LiftAnalysis)
def get_lift(lift_id: str) -> LiftAnalysis:
    return _load_analysis(lift_id)


@app.delete("/api/lifts/{lift_id}", response_model=DeleteResponse)
def delete_lift(lift_id: str) -> DeleteResponse:
    analysis_path = _analysis_path(lift_id)
    existing = _load_analysis(lift_id)

    linked_urls = [existing.videoUrl]
    if existing.angles:
        linked_urls.extend(ang.videoUrl for ang in existing.angles)

    analysis_path.unlink(missing_ok=True)
    still_referenced = _collect_referenced_media()
    proxies_root = PROXIES_DIR.resolve()

    seen_names: set[str] = set()
    for url in linked_urls:
        raw_name = Path(url).name
        if not raw_name or raw_name in seen_names or raw_name in still_referenced:
            continue
        seen_names.add(raw_name)
        if not raw_name.endswith(".mp4") or not re.fullmatch(r"[A-Za-z0-9_.-]+", raw_name):
            continue
        candidate = (PROXIES_DIR / raw_name).resolve()
        if candidate.is_relative_to(proxies_root) and candidate.is_file():
            candidate.unlink(missing_ok=True)

    return DeleteResponse(deleted=True, id=lift_id)


@app.post("/api/lifts/{lift_id}/retrack", response_model=LiftAnalysis)
def retrack_lift(lift_id: str, body: RetrackRequest) -> LiftAnalysis:
    existing = _load_analysis(lift_id)
    target_angle_id = body.angleId

    if existing.angles:
        if target_angle_id is None:
            target_angle_id = existing.activeAngleId or existing.angles[0].angleId
        match_idx = next(
            (idx for idx, ang in enumerate(existing.angles) if ang.angleId == target_angle_id),
            None,
        )
        if match_idx is None:
            raise HTTPException(status_code=404, detail="Angle not found on lift")
        target_angle = existing.angles[match_idx]
        proxy_name = Path(target_angle.videoUrl).name
    else:
        if target_angle_id is not None and target_angle_id != existing.activeAngleId:
            raise HTTPException(status_code=404, detail="Angle not found on lift")
        target_angle = None
        match_idx = None
        proxy_name = Path(existing.videoUrl).name

    proxy_path = _resolve_proxy_path(proxy_name)
    if not proxy_path.exists():
        raise HTTPException(status_code=404, detail="Proxy video not found")

    cur_settings = get_settings()
    try:
        retracked = retrack_lift_manual(
            proxy_path=proxy_path,
            existing=existing,
            plate_center_px=body.plateCenterPx,
            plate_radius_px=body.plateRadiusPx,
            seed_frame=body.seedFrame,
            window_start_sec=body.windowStartSec,
            window_end_sec=body.windowEndSec,
            plate_diameter_mm=cur_settings.plate_diameter_mm,
        )
    except Exception as exc:
        logger.exception("Retrack failed for lift_id=%s", lift_id)
        raise HTTPException(
            status_code=422,
            detail="Retracking failed. Verify calibration seed and video file integrity.",
        ) from exc

    if existing.angles and match_idx is not None and target_angle is not None:
        updated_angle = CameraAngle(
            angleId=target_angle.angleId,
            angleLabel=target_angle.angleLabel,
            videoUrl=target_angle.videoUrl,
            calibration=retracked.calibration,
            trajectory=retracked.trajectory,
            metrics=retracked.metrics,
        )
        new_angles = list(existing.angles)
        new_angles[match_idx] = updated_angle
        primary_id = existing.activeAngleId or existing.angles[0].angleId
        updates: dict = {
            "angles": new_angles,
            "angleCount": len(new_angles),
        }
        if target_angle.angleId == primary_id:
            updates.update(
                {
                    "videoUrl": updated_angle.videoUrl,
                    "calibration": updated_angle.calibration,
                    "trajectory": updated_angle.trajectory,
                    "metrics": updated_angle.metrics,
                }
            )
        updated = existing.model_copy(update=updates)
    else:
        updated = retracked

    _save_analysis(updated)
    return updated


@app.post("/api/upload", response_model=LiftAnalysis)
def upload_lift(
    file: UploadFile = File(...),
    label: Optional[str] = Form(None),
    liftType: Optional[LiftType] = Form(None),
    loadKg: Optional[str] = Form(None),
    rpe: Optional[str] = Form(None),
    sessionDate: Optional[str] = Form(None),
    sessionName: Optional[str] = Form("Training Session"),
    outcome: AttemptOutcome = Form("training"),
    attemptNum: Optional[str] = Form(None),
    notes: str = Form(""),
    attachToLiftId: Optional[str] = Form(None),
    angleLabel: Optional[str] = Form(None),
) -> LiftAnalysis:
    cur_settings = get_settings()
    suffix = Path(file.filename or "").suffix.lower()
    if suffix not in ALLOWED_VIDEO_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Unsupported video file extension. Allowed: .mp4, .mov, .m4v, .webm, .mkv, .avi",
        )

    attach_id = (attachToLiftId or "").strip() or None

    if attach_id is not None:
        existing = _load_analysis(attach_id)
        if existing.angles:
            angles_list = list(existing.angles)
            active_angle_id = existing.activeAngleId or angles_list[0].angleId
        else:
            primary_id = existing.activeAngleId or "primary"
            angles_list = [
                CameraAngle(
                    angleId=primary_id,
                    angleLabel="Primary",
                    videoUrl=existing.videoUrl,
                    calibration=existing.calibration,
                    trajectory=existing.trajectory,
                    metrics=existing.metrics,
                )
            ]
            active_angle_id = primary_id

        eff_angle_label = (angleLabel or "").strip() or f"Angle {len(angles_list) + 1}"
        base_slug = re.sub(r"[^a-z0-9]+", "_", eff_angle_label.lower()).strip("_") or f"angle_{len(angles_list) + 1}"
        existing_ids = {a.angleId for a in angles_list}
        new_angle_id = base_slug
        n_idx = 2
        while new_angle_id in existing_ids:
            new_angle_id = f"{base_slug}_{n_idx}"
            n_idx += 1

        proxy_stem = f"{existing.id}_{new_angle_id}"
        if (PROXIES_DIR / f"{proxy_stem}.mp4").exists():
            proxy_stem = f"{proxy_stem}_{uuid.uuid4().hex[:6]}"
        proxy_path = PROXIES_DIR / f"{proxy_stem}.mp4"

        tmp_path = _save_upload_temp(file, cur_settings.max_upload_mb, suffix)
        try:
            transcode_to_proxy(tmp_path, proxy_path)
            analyzed = analyze_lift_auto(
                proxy_path=proxy_path,
                lift_id=existing.id,
                label=existing.label,
                lift_type=existing.liftType,
                session_date=existing.sessionDate,
                session_name=existing.sessionName,
                outcome=existing.outcome,
                attempt_num=existing.attemptNum,
                load_kg=existing.loadKg,
                rpe=existing.rpe,
                notes=existing.notes,
                plate_diameter_mm=cur_settings.plate_diameter_mm,
            )
            new_angle = CameraAngle(
                angleId=new_angle_id,
                angleLabel=eff_angle_label,
                videoUrl=f"/api/media/{proxy_path.name}",
                calibration=analyzed.calibration,
                trajectory=analyzed.trajectory,
                metrics=analyzed.metrics,
            )
            angles_list.append(new_angle)
            updated = existing.model_copy(
                update={
                    "angles": angles_list,
                    "activeAngleId": active_angle_id,
                    "angleCount": len(angles_list),
                }
            )
            _save_analysis(updated)
            return updated
        except Exception as exc:
            if proxy_path.exists():
                proxy_path.unlink(missing_ok=True)
            logger.exception("Multi-angle video ingestion failed for attachToLiftId=%s", attach_id)
            raise HTTPException(
                status_code=422,
                detail="Video ingestion or computer-vision analysis failed.",
            ) from exc
        finally:
            tmp_path.unlink(missing_ok=True)

    eff_label = (label or "").strip()
    if not eff_label or liftType is None:
        raise HTTPException(status_code=422, detail="Both 'label' and 'liftType' are required for new lift uploads")

    eff_date = (sessionDate or "").strip() or date.today().isoformat()
    eff_session = (sessionName or "").strip() or "Training Session"
    parsed_load = _parse_optional_float(loadKg)
    parsed_rpe = _parse_optional_float(rpe)
    parsed_attempt = _parse_optional_int(attemptNum)

    lift_id = _make_upload_id(eff_label, eff_date)
    proxy_path = PROXIES_DIR / f"{lift_id}.mp4"

    tmp_path = _save_upload_temp(file, cur_settings.max_upload_mb, suffix)
    try:
        transcode_to_proxy(tmp_path, proxy_path)
        analysis = analyze_lift_auto(
            proxy_path=proxy_path,
            lift_id=lift_id,
            label=eff_label,
            lift_type=liftType,
            session_date=eff_date,
            session_name=eff_session,
            outcome=outcome,
            attempt_num=parsed_attempt,
            load_kg=parsed_load,
            rpe=parsed_rpe,
            notes=notes.strip(),
            plate_diameter_mm=cur_settings.plate_diameter_mm,
        )
        _save_analysis(analysis)
        return analysis
    except Exception as exc:
        if proxy_path.exists():
            proxy_path.unlink(missing_ok=True)
        logger.exception("Video ingestion failed for label=%s", eff_label)
        raise HTTPException(
            status_code=422,
            detail="Video ingestion or computer-vision analysis failed.",
        ) from exc
    finally:
        tmp_path.unlink(missing_ok=True)


def _iter_file_range(path: Path, start: int, length: int, chunk_size: int = 65536) -> Iterator[bytes]:
    with path.open("rb") as fh:
        fh.seek(start)
        remaining = length
        while remaining > 0:
            chunk = fh.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@app.get("/api/media/{filename}")
def stream_media(filename: str, request: Request) -> Response:
    media_path = _resolve_proxy_path(filename)
    if not media_path.exists() or not media_path.is_file():
        raise HTTPException(status_code=404, detail="Media file not found")

    file_size = media_path.stat().st_size
    range_header = request.headers.get("range")
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
    }

    if not range_header:
        return StreamingResponse(
            _iter_file_range(media_path, 0, file_size),
            status_code=200,
            media_type="video/mp4",
            headers={**base_headers, "Content-Length": str(file_size)},
        )

    match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not match:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    start_s, end_s = match.groups()
    if start_s == "" and end_s == "":
        return Response(status_code=416, headers={"Content-Range": f"bytes */{file_size}"})

    if start_s == "":
        suffix_len = int(end_s)
        start = max(0, file_size - suffix_len)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s != "" else file_size - 1

    if start >= file_size or end < start:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    end = min(end, file_size - 1)
    content_length = end - start + 1

    headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(content_length),
    }
    return StreamingResponse(
        _iter_file_range(media_path, start, content_length),
        status_code=206,
        media_type="video/mp4",
        headers=headers,
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=settings.backend_host, port=settings.backend_port)
