"""ENGRAM built-in local voice bridge.

The desktop app copies this file into its resources and runs it with the
bundled Python interpreter. It uses the app's bundled ``voice_studio`` package
(read-only) for offline speech recognition and synthesis. No network service,
browser speech API or separately installed program is used.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import traceback
from pathlib import Path

RESULT_PREFIX = "ENGRAM_VOICE_RESULT="
REBECCA_PROFILE_ID = "voice_57373fea79f3473e"
REBECCA_PROFILE_SHA256 = (
    "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29"
)
STAGED_PROFILE_PATH = Path("profile-library") / "audited" / (
    "Rebecca_Final_Audited_Voice_Profile.json"
)


def _read_request() -> dict:
    raw = sys.stdin.read()
    if len(raw) > 32 * 1024 * 1024:
        raise ValueError("Voice task request is too large.")
    payload = json.loads(raw)
    if not isinstance(payload, dict) or payload.get("schema_version") != "1.0.0":
        raise ValueError("Unsupported voice task schema.")
    return payload


def _write_json_atomic(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    temporary.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False),
        encoding="utf-8",
    )
    os.replace(temporary, path)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _open_studio(workspace: str):
    from voice_studio.engine import Studio

    return Studio(Path(workspace))


def _ensure_profile(workspace: str, profile_id: str) -> dict:
    """Register the pinned audited profile in ENGRAM's local voice workspace.

    The audited JSON is staged by the app after its SHA-256 has been verified.
    If a local voice profile already exists, it is returned unchanged so a
    revision mismatch still fails closed.
    """
    studio = _open_studio(workspace)
    existing = next(
        (profile for profile in studio.profiles() if profile.get("id") == profile_id),
        None,
    )
    if existing is not None:
        return existing
    if profile_id != REBECCA_PROFILE_ID:
        raise ValueError("Voice profile not found in the local voice workspace.")

    staged = Path(workspace) / STAGED_PROFILE_PATH
    if not staged.is_file():
        raise ValueError("The audited voice profile source is not staged in this app.")
    raw = staged.read_bytes()
    if hashlib.sha256(raw).hexdigest() != REBECCA_PROFILE_SHA256:
        raise ValueError("The audited voice profile source failed its SHA-256 check.")
    document = json.loads(raw.decode("utf-8"))
    profile = document.get("profile") if isinstance(document, dict) else None
    if not isinstance(profile, dict):
        raise ValueError("The audited voice profile source is incomplete.")
    if profile.get("id") != profile_id or profile.get("revision") != 2:
        raise ValueError("The audited voice profile identity does not match registration.")
    name = profile.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("The audited voice profile is missing its name.")

    from voice_studio import research
    from voice_studio.engine import now

    sources = [
        source
        for source in profile.get("sources", [])
        if isinstance(source, dict) and isinstance(source.get("id"), str)
    ]
    character = research.validate_character(
        profile.get("character") or {},
        {source["id"] for source in sources},
    )
    created_at = profile.get("created_at")
    if not isinstance(created_at, str) or not created_at:
        created_at = now()
    updated_at = profile.get("updated_at")
    if not isinstance(updated_at, str) or not updated_at:
        updated_at = created_at
    record = {
        "id": profile_id,
        "name": name.strip()[:100],
        "notes": str(profile.get("notes", ""))[:10000],
        "language": str(profile.get("language", ""))[:80],
        "created_at": created_at,
        "updated_at": updated_at,
        "revision": 2,
        "character": character,
        "sources": sources,
    }
    # Re-read before writing so a concurrently created profile is never overwritten.
    current = studio.profiles()
    if not any(item.get("id") == profile_id for item in current):
        current.append(record)
        _write_json_atomic(studio.profiles_file, current)
    return next(item for item in studio.profiles() if item.get("id") == profile_id)


def _has_reference_profile(studio, profile_id: str) -> bool:
    """True when the workspace has an eligible reference clip bound to the profile."""
    try:
        for record in studio.records():
            bindings = record.get("bindings") or {}
            if profile_id not in bindings.values():
                continue
            for segment in record.get("segments") or []:
                if bindings.get(segment.get("speaker")) != profile_id:
                    continue
                if not str(segment.get("text", "")).strip():
                    continue
                if segment.get("purity") == "unreviewed":
                    continue
                duration = float(segment.get("end", 0)) - float(segment.get("start", 0))
                if 0.2 <= duration <= 20:
                    return True
    except Exception:
        return False
    return False


def _op_health(env: dict, args: dict) -> dict:
    from voice_studio import runtime

    return runtime.health(full=args.get("full") is True)


def _op_capabilities(env: dict, args: dict) -> dict:
    from voice_studio import languages, runtime

    health = runtime.health(full=False)
    model_root = Path(env["model_root"])
    asr_available = (
        (model_root / "asr").is_dir() and (model_root / "asr" / "model.bin").is_file()
    )
    runtime_ready = health.get("passed") is True and health.get("offline") is True
    transcription_ready = runtime_ready and asr_available
    return {
        "runtime": health,
        "transcription": {
            "available": transcription_ready,
            "engine": "faster-whisper-base",
            "reason": None
            if transcription_ready
            else "The bundled speech recognition model is missing or failed its offline check.",
        },
        "synthesis": {
            "available": runtime_ready,
            "engine": "f5-vocos+generic",
            "reference_conditioned_when_available": True,
        },
        "audio": {
            "input_format": "audio/wav",
            "sample_rate_hz": 16000,
            "channels": 1,
            "encoding": "pcm_s16le",
            "max_duration_seconds": 30,
            "max_bytes": 1_000_000,
        },
        "languages": list(languages.LOCALES),
        "input_streaming": False,
        "processing": "One completed utterance or reply per isolated local worker process.",
    }


def _op_profile_check(env: dict, args: dict) -> dict:
    profile_id = args.get("profile_id")
    if not isinstance(profile_id, str) or not re.fullmatch(r"voice_[a-f0-9]{16}", profile_id):
        raise ValueError("A valid voice profile identifier is required.")
    profile = _ensure_profile(env["workspace"], profile_id)
    studio = _open_studio(env["workspace"])
    return {
        "profile_id": profile.get("id"),
        "revision": profile.get("revision", 0),
        "name": profile.get("name"),
        "reference_conditioned": _has_reference_profile(studio, profile_id),
    }


def _op_generate(env: dict, args: dict) -> dict:
    from voice_studio.synthesis import RenderManager

    profile_id = args.get("pid")
    if not isinstance(profile_id, str) or not re.fullmatch(r"voice_[a-f0-9]{16}", profile_id):
        raise ValueError("A valid voice profile identifier is required.")
    text = args.get("text")
    if not isinstance(text, str):
        raise ValueError("Spoken text is required.")
    style = args.get("style") if isinstance(args.get("style"), str) else "neutral"
    rate = args.get("rate", 1)
    seed = args.get("seed", 20261012)
    steps = args.get("steps", 32)
    language = args.get("language") if isinstance(args.get("language"), str) else "en"
    requested_engine = args.get("engine") if isinstance(args.get("engine"), str) else "auto"
    if requested_engine not in ("auto", "f5", "espeak"):
        raise ValueError("Unsupported speech engine.")

    workspace = env["workspace"]
    profile = _ensure_profile(workspace, profile_id)
    if profile.get("revision") != 2:
        raise ValueError("The registered voice profile revision does not match.")
    studio = _open_studio(workspace)
    has_reference = _has_reference_profile(studio, profile_id)
    if requested_engine == "auto":
        # Use the reference-conditioned voice when a verified local reference is
        # present and the selected language is supported; otherwise speak with
        # the bundled generic engine. The audit records the engine actually used.
        engine = "f5" if has_reference and language in ("en", "zh-Hans") else "espeak"
    else:
        engine = requested_engine
    if engine == "f5" and not has_reference:
        raise ValueError("The local voice profile has no eligible reference audio.")
    manager = RenderManager(studio)
    return manager.generate(
        pid=profile_id,
        text=text,
        style=style,
        rate=rate,
        seed=seed,
        steps=steps,
        language=language,
        engine=engine,
        disclosure_in_audio=False,
    )


def _op_transcribe(env: dict, args: dict) -> dict:
    from voice_studio import audio as audio_module, models

    encoded = args.get("audio_base64")
    if not isinstance(encoded, str):
        raise ValueError("Audio bytes are required.")
    try:
        audio_bytes = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise ValueError("Audio bytes are not valid base64.") from exc
    if not audio_bytes or len(audio_bytes) > 1_000_000:
        raise ValueError("Audio must be between 1 byte and 1 MB.")
    language = args.get("language") if isinstance(args.get("language"), str) else "auto"
    if not re.fullmatch(r"[A-Za-z0-9-]{1,16}", language):
        raise ValueError("Unsupported transcription language.")

    temp_dir = Path(env["workspace"]) / "tmp"
    temp_dir.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    with tempfile.NamedTemporaryFile(dir=temp_dir, suffix=".wav", delete=False) as handle:
        handle.write(audio_bytes)
        wav_path = Path(handle.name)
    try:
        sample_rate, samples = audio_module.read_audio(wav_path)
        mono = audio_module.mono(samples)
        duration_seconds = len(mono) / float(sample_rate) if sample_rate else 0.0
        result = models.transcribe(samples, sample_rate, "base", language)
    finally:
        try:
            wav_path.unlink()
        except OSError:
            pass
    segments = result.get("segments") if isinstance(result, dict) else None
    if not isinstance(segments, list):
        raise ValueError("The local recognizer returned an invalid result.")
    chunks = []
    for segment in segments:
        if not isinstance(segment, dict):
            continue
        chunks.append(
            {
                "start": float(segment.get("start", 0.0)),
                "end": float(segment.get("end", 0.0)),
                "text": str(segment.get("text", "")).strip(),
            }
        )
    text = " ".join(chunk["text"] for chunk in chunks if chunk["text"]).strip()
    detected = result.get("language")
    if not isinstance(detected, str) or not detected:
        detected = None if language == "auto" else language
    return {
        "text": text,
        "language": detected,
        "duration_seconds": round(duration_seconds, 3),
        "processing_ms": int((time.monotonic() - started) * 1000),
        "chunks": chunks,
        "engine": "faster-whisper-base",
    }


_HANDLERS = {
    "health": _op_health,
    "capabilities": _op_capabilities,
    "profile_check": _op_profile_check,
    "generate": _op_generate,
    "transcribe": _op_transcribe,
}


def run(env: dict, payload: dict):
    operation = payload.get("operation")
    args = payload.get("args") or {}
    if not isinstance(args, dict):
        raise ValueError("Voice task arguments must be an object.")
    handler = _HANDLERS.get(operation)
    if handler is None:
        raise ValueError("Unsupported voice task operation.")
    return handler(env, args)


def main() -> int:
    output = {"ok": False, "error": "Voice task failed."}
    exit_code = 1
    try:
        payload = _read_request()
        workspace = Path(payload["workspace"]).resolve()
        model_root = Path(payload["model_root"]).resolve()
        workspace.mkdir(parents=True, exist_ok=True)
        os.environ["VOICE_STUDIO_MODEL_ROOT"] = str(model_root)
        os.environ["VOICE_STUDIO_OFFLINE"] = "1"
        for key, value in {
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "HF_HUB_DISABLE_TELEMETRY": "1",
            "DO_NOT_TRACK": "1",
            "TOKENIZERS_PARALLELISM": "false",
        }.items():
            os.environ[key] = value
        from voice_studio import runtime

        runtime.enforce_offline()
        env = {"workspace": str(workspace), "model_root": str(model_root)}
        output = {"ok": True, "result": run(env, payload)}
        exit_code = 0
    except Exception as exc:
        output = {"ok": False, "error": str(exc) or "Voice task failed."}
        print(traceback.format_exc(), file=sys.stderr)
    print(
        RESULT_PREFIX
        + json.dumps(output, ensure_ascii=False, separators=(",", ":"), allow_nan=False),
        flush=True,
    )
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
