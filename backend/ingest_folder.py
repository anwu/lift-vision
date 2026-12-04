"""Generic CLI batch video ingester for Lift Vision (`apps/lift-vision`).

Scans a video folder (defaulting to `LIFT_VISION_VIDEOS_DIR` from `.env`) or reads an
optional JSON manifest, transcodes clips into keyframe-dense H.264 MP4 proxies,
auto-pairs multi-angle recordings sharing a filename stem (e.g. `squat1.mp4` +
`squat1_side.mp4` or `squat1_phone.mp4`), and writes calibrated LiftAnalysis JSONs.

Usage:
  python -m backend.ingest_folder
  python -m backend.ingest_folder --dir ./my_clips --session-name "Friday Squat" --session-date 2026-12-04
  python -m backend.ingest_folder --manifest ./session_manifest.json
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import date
from pathlib import Path
from typing import Any, Optional

APP_ROOT = Path(__file__).resolve().parents[1]
if str(APP_ROOT) not in sys.path:
    sys.path.insert(0, str(APP_ROOT))

from backend.config import get_settings
from backend.cv_engine import analyze_lift_auto, transcode_to_proxy
from backend.models import AttemptOutcome, CameraAngle, LiftAnalysis, LiftType

ALLOWED_VIDEO_EXTENSIONS = frozenset({".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"})
ANGLE_SUFFIX_TOKENS = frozenset(
    {
        "side",
        "phone",
        "front",
        "back",
        "rear",
        "45",
        "45deg",
        "left",
        "right",
        "overhead",
        "wide",
        "tight",
        "closeup",
        "primary",
        "secondary",
    }
)
ANGLE_PATTERN = re.compile(r"^(?P<base>.+?)[_-](?P<tag>[A-Za-z0-9]+)$")
DATE_PREFIX_PATTERN = re.compile(r"(?P<y>20\d{2})[-_]?(?P<m>\d{2})[-_]?(?P<d>\d{2})")


def infer_lift_type(name: str) -> Optional[LiftType]:
    """Infer squat/bench/deadlift from filename or label tokens."""
    low = name.lower()
    tokens = set(re.split(r"[^a-z0-9]+", low))
    if "squat" in low or tokens & {"sq", "squats", "ssb", "hb", "lb"}:
        return "squat"
    if "bench" in low or tokens & {"bp", "larsen", "spoto"}:
        return "bench"
    if "deadlift" in low or tokens & {"dl", "sumo", "rdl"}:
        return "deadlift"
    return None


def split_angle_suffix(stem: str) -> tuple[str, Optional[str]]:
    """Split trailing camera angle suffix (`_side`, `_phone`, `_cam2`, etc.) from stem."""
    m = ANGLE_PATTERN.match(stem)
    if not m:
        return stem, None
    base = m.group("base").strip("_-")
    tag = m.group("tag")
    tag_low = tag.lower()
    if base and (tag_low in ANGLE_SUFFIX_TOKENS or re.fullmatch(r"(?:cam|angle)\d+", tag_low)):
        return base, tag
    return stem, None


def infer_session_date(stem: str, fallback_date: str) -> str:
    m = DATE_PREFIX_PATTERN.search(stem)
    if not m:
        return fallback_date
    try:
        parsed = date(int(m.group("y")), int(m.group("m")), int(m.group("d")))
        return parsed.isoformat()
    except ValueError:
        return fallback_date


def make_label_from_stem(base_stem: str) -> str:
    cleaned = DATE_PREFIX_PATTERN.sub("", base_stem).strip("_- ")
    if not cleaned:
        cleaned = base_stem
    words = [w for w in re.split(r"[_\-\s]+", cleaned) if w]
    return " ".join(w.capitalize() if not w.isupper() else w for w in words) or "Lift"


def make_lift_id(raw_id: Optional[str], base_stem: str, session_date: str) -> str:
    if raw_id:
        slug = re.sub(r"[^A-Za-z0-9_.-]+", "_", raw_id.strip()).strip("_")
        if slug:
            return slug
    date_tag = re.sub(r"[^0-9]", "", session_date)[:8]
    stem_slug = re.sub(r"[^A-Za-z0-9]+", "_", base_stem).strip("_") or "lift"
    if date_tag and not stem_slug.startswith(date_tag):
        return f"{date_tag}_{stem_slug}"
    return stem_slug


def _slugify_angle(label: str, fallback: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")
    return slug or fallback


def _resolve_manifest_file(raw_path: str, search_dirs: list[Path]) -> Path:
    p = Path(raw_path).expanduser()
    if p.is_absolute():
        return p.resolve()
    for base in search_dirs:
        cand = (base / p).resolve()
        if cand.exists():
            return cand
    return (search_dirs[0] / p).resolve()


def _build_jobs_from_manifest(
    manifest_path: Path,
    videos_dir: Path,
    default_session_name: str,
    default_session_date: Optional[str],
    default_lift_type: Optional[LiftType],
    default_outcome: AttemptOutcome,
) -> list[dict[str, Any]]:
    payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(payload, dict):
        items = payload.get("lifts") or []
        top_session_name = str(payload.get("sessionName") or default_session_name)
        top_session_date = payload.get("sessionDate") or default_session_date
        top_outcome = payload.get("outcome") or default_outcome
    elif isinstance(payload, list):
        items = payload
        top_session_name = default_session_name
        top_session_date = default_session_date
        top_outcome = default_outcome
    else:
        raise ValueError("Manifest JSON must be a list of lift objects or an object containing 'lifts'.")

    search_dirs = [videos_dir, manifest_path.parent]
    jobs: list[dict[str, Any]] = []
    today_iso = date.today().isoformat()

    for idx, entry in enumerate(items, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"Manifest entry #{idx} must be a JSON object")

        raw_angles = entry.get("angles")
        raw_files = entry.get("files")
        angle_specs: list[tuple[Path, str]] = []

        if isinstance(raw_angles, list) and raw_angles:
            for a_idx, ang in enumerate(raw_angles, 1):
                if not isinstance(ang, dict) or not ang.get("file"):
                    raise ValueError(f"Manifest entry #{idx} angle #{a_idx} requires 'file'")
                fpath = _resolve_manifest_file(str(ang["file"]), search_dirs)
                alabel = str(ang.get("angleLabel") or ("Primary" if a_idx == 1 else f"Angle {a_idx}"))
                angle_specs.append((fpath, alabel))
        elif isinstance(raw_files, list) and raw_files:
            for a_idx, fitem in enumerate(raw_files, 1):
                fpath = _resolve_manifest_file(str(fitem), search_dirs)
                _, tag = split_angle_suffix(fpath.stem)
                alabel = tag.capitalize() if tag else ("Primary" if a_idx == 1 else f"Angle {a_idx}")
                angle_specs.append((fpath, alabel))
        elif entry.get("file"):
            fpath = _resolve_manifest_file(str(entry["file"]), search_dirs)
            alabel = str(entry.get("angleLabel") or "Primary")
            angle_specs.append((fpath, alabel))
        else:
            raise ValueError(f"Manifest entry #{idx} must specify 'file', 'files', or 'angles'")

        for fpath, _ in angle_specs:
            if not fpath.is_file():
                raise FileNotFoundError(f"Manifest video file not found: {fpath}")
            if fpath.suffix.lower() not in ALLOWED_VIDEO_EXTENSIONS:
                raise ValueError(f"Unsupported video extension in manifest: {fpath.name}")

        base_stem, _ = split_angle_suffix(angle_specs[0][0].stem)
        eff_date = str(
            entry.get("sessionDate")
            or top_session_date
            or infer_session_date(base_stem, today_iso)
        )
        eff_session = str(entry.get("sessionName") or top_session_name)
        eff_label = str(entry.get("label") or make_label_from_stem(base_stem))
        eff_type: Optional[LiftType] = entry.get("liftType") or default_lift_type or infer_lift_type(f"{eff_label} {base_stem}")
        if eff_type not in ("squat", "bench", "deadlift"):
            raise ValueError(
                f"Manifest entry #{idx} ('{eff_label}') is missing liftType and could not infer it from filename"
            )
        eff_outcome = str(entry.get("outcome") or top_outcome)
        if eff_outcome not in ("good", "miss", "training"):
            raise ValueError(f"Invalid outcome {eff_outcome!r} in manifest entry #{idx}")

        jobs.append(
            {
                "id": make_lift_id(entry.get("id"), base_stem, eff_date),
                "label": eff_label,
                "liftType": eff_type,
                "sessionDate": eff_date,
                "sessionName": eff_session,
                "outcome": eff_outcome,
                "attemptNum": entry.get("attemptNum"),
                "loadKg": entry.get("loadKg"),
                "rpe": entry.get("rpe"),
                "notes": str(entry.get("notes") or ""),
                "angles": angle_specs,
            }
        )
    return jobs


def _build_jobs_from_folder(
    videos_dir: Path,
    default_session_name: str,
    default_session_date: Optional[str],
    default_lift_type: Optional[LiftType],
    default_outcome: AttemptOutcome,
) -> list[dict[str, Any]]:
    if not videos_dir.exists():
        raise FileNotFoundError(f"Video directory not found: {videos_dir}")

    candidates = sorted(
        (
            p
            for p in videos_dir.iterdir()
            if p.is_file() and p.suffix.lower() in ALLOWED_VIDEO_EXTENSIONS
        ),
        key=lambda p: p.name.lower(),
    )
    if not candidates:
        return []

    grouped: dict[str, list[tuple[Path, str, Optional[str]]]] = {}
    for clip in candidates:
        base_stem, tag = split_angle_suffix(clip.stem)
        grouped.setdefault(base_stem.lower(), []).append((clip, base_stem, tag))

    today_iso = date.today().isoformat()
    jobs: list[dict[str, Any]] = []

    for _, items in grouped.items():
        # Prefer untagged primary clip first, then secondary angle tags sorted cleanly
        items_sorted = sorted(items, key=lambda x: (0 if x[2] is None else 1, (x[2] or "").lower(), x[0].name.lower()))
        base_stem = items_sorted[0][1]
        inferred_type = default_lift_type or infer_lift_type(base_stem)
        if inferred_type is None:
            print(f"[skip] Could not infer lift type from '{base_stem}' (pass --lift-type or rename file)")
            continue

        eff_date = default_session_date or infer_session_date(base_stem, today_iso)
        eff_label = make_label_from_stem(base_stem)
        lift_id = make_lift_id(None, base_stem, eff_date)

        angle_specs: list[tuple[Path, str]] = []
        for idx, (clip, _, tag) in enumerate(items_sorted):
            if idx == 0 and tag is None:
                alabel = "Primary"
            elif tag is not None:
                alabel = tag.capitalize()
            else:
                alabel = f"Angle {idx + 1}"
            angle_specs.append((clip, alabel))

        jobs.append(
            {
                "id": lift_id,
                "label": eff_label,
                "liftType": inferred_type,
                "sessionDate": eff_date,
                "sessionName": default_session_name,
                "outcome": default_outcome,
                "attemptNum": None,
                "loadKg": None,
                "rpe": None,
                "notes": "",
                "angles": angle_specs,
            }
        )

    return jobs


def ingest_jobs(
    jobs: list[dict[str, Any]],
    overwrite: bool = False,
    dry_run: bool = False,
) -> tuple[int, int]:
    settings = get_settings()
    proxies_dir = settings.data_dir / "proxies"
    analyses_dir = settings.data_dir / "analyses"
    proxies_dir.mkdir(parents=True, exist_ok=True)
    analyses_dir.mkdir(parents=True, exist_ok=True)

    processed = 0
    skipped = 0

    for job in jobs:
        lift_id: str = job["id"]
        json_path = analyses_dir / f"{lift_id}.json"
        if json_path.exists() and not overwrite:
            print(f"[cached] {lift_id} already indexed ({json_path.name})")
            skipped += 1
            continue

        angle_specs: list[tuple[Path, str]] = job["angles"]
        if dry_run:
            ang_desc = ", ".join(f"{p.name} ({lbl})" for p, lbl in angle_specs)
            print(f"[dry-run] {lift_id} | {job['liftType']} | {job['label']} | angles: {ang_desc}")
            processed += 1
            continue

        print(f"[ingest] {lift_id} ({job['liftType']}) — {len(angle_specs)} angle(s)")
        used_angle_ids: set[str] = set()
        angle_models: list[CameraAngle] = []
        primary_analysis: Optional[LiftAnalysis] = None

        for idx, (src_path, angle_label) in enumerate(angle_specs):
            base_aid = _slugify_angle(angle_label, "primary" if idx == 0 else f"angle_{idx + 1}")
            angle_id = base_aid
            n_idx = 2
            while angle_id in used_angle_ids:
                angle_id = f"{base_aid}_{n_idx}"
                n_idx += 1
            used_angle_ids.add(angle_id)

            proxy_name = f"{lift_id}.mp4" if idx == 0 else f"{lift_id}_{angle_id}.mp4"
            proxy_path = proxies_dir / proxy_name
            transcode_to_proxy(src_path, proxy_path)

            analyzed = analyze_lift_auto(
                proxy_path=proxy_path,
                lift_id=lift_id,
                label=job["label"],
                lift_type=job["liftType"],
                session_date=job["sessionDate"],
                session_name=job["sessionName"],
                outcome=job["outcome"],
                attempt_num=job.get("attemptNum"),
                load_kg=job.get("loadKg"),
                rpe=job.get("rpe"),
                notes=job.get("notes", ""),
                plate_diameter_mm=settings.plate_diameter_mm,
            )

            if idx == 0:
                primary_analysis = analyzed

            angle_models.append(
                CameraAngle(
                    angleId=angle_id,
                    angleLabel=angle_label,
                    videoUrl=f"/api/media/{proxy_path.name}",
                    calibration=analyzed.calibration,
                    trajectory=analyzed.trajectory,
                    metrics=analyzed.metrics,
                )
            )

        assert primary_analysis is not None
        if len(angle_models) > 1:
            final_analysis = primary_analysis.model_copy(
                update={
                    "angles": angle_models,
                    "activeAngleId": angle_models[0].angleId,
                    "angleCount": len(angle_models),
                }
            )
        else:
            final_analysis = primary_analysis.model_copy(update={"angleCount": 1})

        json_path.write_text(final_analysis.model_dump_json(indent=2), encoding="utf-8")
        m = final_analysis.metrics
        print(
            f"  -> saved {json_path.name}: MCV={m.meanConcentricVelMs:.3f} m/s | "
            f"ROM={m.romCm:.1f} cm | angles={final_analysis.angleCount}"
        )
        processed += 1

    return processed, skipped


def main() -> None:
    settings = get_settings()
    parser = argparse.ArgumentParser(
        description="Batch-ingest a folder of lift videos into Lift Vision with auto multi-angle pairing."
    )
    parser.add_argument(
        "--dir",
        type=Path,
        default=settings.videos_dir,
        help="Folder containing raw lift videos (defaults to LIFT_VISION_VIDEOS_DIR)",
    )
    parser.add_argument(
        "--session-name",
        default="Training Session",
        help="Session display name (default: 'Training Session')",
    )
    parser.add_argument(
        "--session-date",
        default=None,
        help="Session date YYYY-MM-DD (defaults to date inferred from filename or today)",
    )
    parser.add_argument(
        "--lift-type",
        choices=["squat", "bench", "deadlift"],
        default=None,
        help="Optional explicit lift type (otherwise inferred from each filename)",
    )
    parser.add_argument(
        "--outcome",
        choices=["good", "miss", "training"],
        default="training",
        help="Default attempt outcome (default: training)",
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        default=None,
        help="Optional JSON manifest file describing clips, metadata, and multi-angle pairings",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Re-transcode and re-analyze lifts that already have a JSON analysis",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print discovered lifts and camera pairings without running ffmpeg or CV",
    )
    args = parser.parse_args()

    videos_dir = args.dir.expanduser().resolve()
    if args.manifest is not None:
        manifest_path = args.manifest.expanduser().resolve()
        if not manifest_path.is_file():
            raise FileNotFoundError(f"Manifest file not found: {manifest_path}")
        jobs = _build_jobs_from_manifest(
            manifest_path=manifest_path,
            videos_dir=videos_dir,
            default_session_name=args.session_name,
            default_session_date=args.session_date,
            default_lift_type=args.lift_type,
            default_outcome=args.outcome,
        )
    else:
        jobs = _build_jobs_from_folder(
            videos_dir=videos_dir,
            default_session_name=args.session_name,
            default_session_date=args.session_date,
            default_lift_type=args.lift_type,
            default_outcome=args.outcome,
        )

    if not jobs:
        print(f"No ingestible clips found in {videos_dir}")
        return

    processed, skipped = ingest_jobs(jobs, overwrite=args.overwrite, dry_run=args.dry_run)
    print(f"Done: {processed} processed, {skipped} skipped.")


if __name__ == "__main__":
    main()
