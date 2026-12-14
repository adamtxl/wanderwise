#!/usr/bin/env python3
"""WP-01D: record pre-deployment release history, fail-closed.

Validates `flyctl releases --json` against the documented Fly
release schema (ID, Version integer, Status, ImageRef, CreatedAt).
Genuinely empty history succeeds and is recorded. Any entry that
is not a recognizable release, lacks valid version/status
metadata, or is a complete release without a usable nonblank
ImageRef fails visibly so deployment does not proceed on
unusable rollback metadata. An older release is never silently
substituted when the current complete release is unusable.
Legitimate incomplete/failed releases may lack an image.

A complete release is not proof of health; the summary says so
and points operators at deployment and smoke-check evidence when
choosing a rollback target.
"""
import json
import sys

# Release states Fly reports; anything else is unrecognizable.
KNOWN_STATUSES = {"complete", "failed", "pending", "running", "cancelled"}


def fail(message: str) -> int:
    print(f"::error::Release history capture failed: {message}", file=sys.stderr)
    return 1


def validate(entry, index):
    """Return an error string, or None if the entry is valid."""
    where = f"release entry {index}"
    if not isinstance(entry, dict):
        return f"{where} is not an object"
    version = entry.get("Version")
    if isinstance(version, bool) or not isinstance(version, int) or version <= 0:
        return f"{where} has missing or invalid Version"
    status = entry.get("Status")
    if not isinstance(status, str) or status not in KNOWN_STATUSES:
        return f"{where} has missing or unrecognized Status"
    if "ID" in entry and not isinstance(entry["ID"], str):
        return f"{where} has invalid ID"
    if "CreatedAt" in entry and not isinstance(entry["CreatedAt"], str):
        return f"{where} has invalid CreatedAt"
    image = entry.get("ImageRef")
    if status == "complete":
        if not isinstance(image, str) or not image.strip():
            return f"{where} is complete but has no usable ImageRef"
    elif image is not None and not isinstance(image, str):
        return f"{where} has invalid ImageRef"
    return None


def main() -> int:
    try:
        with open(sys.argv[1]) as fh:
            releases = json.load(fh)
    except (OSError, json.JSONDecodeError, ValueError) as err:
        return fail(f"unreadable or malformed JSON ({type(err).__name__})")
    if not isinstance(releases, list):
        return fail("expected a JSON array of releases")
    for index, entry in enumerate(releases):
        error = validate(entry, index)
        if error:
            return fail(error)

    print("## Pre-deployment release history")
    if not releases:
        print("- Release history is genuinely empty (no prior releases).")
        print("- Rollback after this deploy would need an explicit image.")
        return 0

    complete = [r for r in releases if r["Status"] == "complete"]
    if complete:
        current = complete[0]
        print(f"- Current release: v{current['Version']} `{current['ImageRef'].strip()}`")
    else:
        print("- No complete release in recent history.")
    print(
        "- A complete release is not verified healthy. Choose a rollback "
        "target from a deployment run whose smoke check passed; image "
        "labels carry the commit SHA (`git-<sha>`)."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
