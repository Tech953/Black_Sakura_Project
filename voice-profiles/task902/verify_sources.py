#!/usr/bin/env python3
"""Task 902: read-only, offline source preflight. Never creates a binding."""
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
EXPECTED_REBECCA = "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29"
EXPECTED_CREW = "570ab7e3c6a4b207f3da7b48863ed5a70d749b36aff274b3cb6471b06da9aea4"

def verify_file(path, expected):
    if path.is_symlink():
        raise ValueError("Symlink source rejected")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError("SHA-256 mismatch: " + path.name)
    return data

def main():
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    if manifest["task"] != 902 or manifest["profile"]["sha256"] != EXPECTED_REBECCA or manifest["crew"]["sha256"] != EXPECTED_CREW:
        raise ValueError("Unexpected manifest")
    rebecca = json.loads(verify_file(ROOT.parent / "Rebecca_Final_Audited_Voice_Profile.json", EXPECTED_REBECCA))
    p = rebecca["profile"]
    if p["id"] != "voice_57373fea79f3473e" or p["revision"] != 2 or rebecca["schema_version"] != "1.0.0":
        raise ValueError("Unexpected profile identity/revision/schema")
    crew = verify_file(ROOT / "Ch-IO-crew-voice-profiles-draft.md", EXPECTED_CREW).decode("utf-8")
    for heading in ("## Sasha Yakovleva", "## T-Bug", "## Arezo", "## Ilex"):
        if heading not in crew:
            raise ValueError("Missing draft heading: " + heading)
    print(json.dumps({"task": 902, "source_integrity": "pass", "rebecca": {"profile_id": p["id"], "revision": p["revision"], "binding": "not_performed"}, "crew": {"count": 4, "status": "unaudited_unbound"}, "inference": "not_tested", "protected_components": "excluded"}, indent=2))
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print("Task 902 preflight failed: " + str(exc), file=sys.stderr)
        sys.exit(1)
