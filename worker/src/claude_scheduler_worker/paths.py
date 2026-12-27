"""Project directories must be allowlisted on this machine, unless it grants full access."""

from __future__ import annotations

import os
from pathlib import Path

from .config import AllowedProject, Config


class PathNotAllowed(Exception):
    pass


def allowed_paths(config: Config) -> list[str]:
    """What the dashboard shows. "/" stands for full access."""
    return ["/"] if config.full_access else [str(p.path) for p in config.projects]


def resolve_project(config: Config, requested: str) -> tuple[Path, AllowedProject]:
    """Return the canonical directory and the allowlist entry that covers it.

    Symlinks are resolved on both sides first, so neither `..` nor a link inside
    an allowed directory can lead somewhere else."""
    if not requested.startswith("/") or "\x00" in requested or ".." in Path(requested).parts:
        raise PathNotAllowed(f"Not a valid absolute project path: {requested!r}")
    try:
        path = Path(requested).resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise PathNotAllowed(f"Project directory does not exist: {requested}") from error
    if not path.is_dir():
        raise PathNotAllowed(f"Not a directory: {requested}")

    for private in (config.config_dir, config.state_dir):
        private = private.resolve()
        if private.is_relative_to(path) or path.is_relative_to(private):
            raise PathNotAllowed(f"{path} contains the worker's own credentials or state. Use a more specific directory.")

    matches = []
    for entry in config.projects:
        try:
            allowed = entry.path.resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if path == allowed or path.is_relative_to(allowed):
            matches.append((len(allowed.parts), allowed, entry))
    if config.full_access:
        matches = [(0, path, AllowedProject(path, allow_trusted=True, any_test_command=True))]
    if not matches:
        raise PathNotAllowed(f"{path} is not in this machine's allowlist. On the machine, run: "
                             f"claude-scheduler-worker add-project {path}")
    if not os.access(path, os.R_OK | os.W_OK | os.X_OK):
        raise PathNotAllowed(f"The worker's user cannot write to {path}")
    return path, max(matches, key=lambda m: m[0])[2]
