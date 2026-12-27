"""Removes secrets from text before it leaves this machine. Best effort: it
covers known formats, the worker's own credentials and the project's .env files."""

from __future__ import annotations

import re
from pathlib import Path

MASK = "[REDACTED]"

PATTERNS = [
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)", re.S),
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"),  # Anthropic, OpenAI and similar
    re.compile(r"\bsb_secret_[A-Za-z0-9_-]{8,}"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bglpat-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b"),
    re.compile(r"\bAIza[A-Za-z0-9_-]{30,}"),
    re.compile(r"\bxox[abeoprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\bnpm_[A-Za-z0-9]{30,}|\bnfp_[A-Za-z0-9]{30,}|\bsbp_[a-f0-9]{30,}"),
    re.compile(r"\b(?:sk|rk|pk)_live_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}"),
    re.compile(r"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),  # Telegram bot token
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),  # JWT
]
BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{16,}")
URL_PASSWORD = re.compile(r"(\b[a-z][a-z0-9+.-]*://[^\s:/@]+:)[^\s@/]+(@)", re.I)
ASSIGNMENT = re.compile(
    r"""(?ix)\b([a-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[a-z0-9_-]*
        ["']?\s*[:=]\s*["']?)([^\s"',;]{6,})""")
SENSITIVE_NAME = re.compile(r"(?i)password|passwd|secret|token|key|credential|dsn|database_url")


class Redactor:
    def __init__(self, secrets: list[str] | None = None):
        self._secrets = sorted({s for s in secrets or [] if len(s) >= 6}, key=len, reverse=True)

    def with_project(self, project: Path) -> "Redactor":
        """Also hide values from the project's own .env files."""
        values = list(self._secrets)
        for path in sorted(project.glob(".env*"))[:10]:
            try:
                if not path.is_file() or path.stat().st_size > 100_000:
                    continue
                lines = path.read_text(errors="replace").splitlines()
            except OSError:
                continue
            for line in lines:
                name, separator, value = line.partition("=")
                value = value.strip().strip("\"'")
                if separator and len(value) >= 8 and SENSITIVE_NAME.search(name):
                    values.append(value)
        return Redactor(values)

    def __call__(self, text: str) -> str:
        for secret in self._secrets:
            text = text.replace(secret, MASK)
        for pattern in PATTERNS:
            text = pattern.sub(MASK, text)
        text = BEARER.sub(rf"\1 {MASK}", text)
        text = URL_PASSWORD.sub(rf"\1{MASK}\2", text)
        text = ASSIGNMENT.sub(rf"\1{MASK}", text)
        # PostgreSQL text and jsonb cannot hold NUL. Surrogates are not valid UTF-8.
        return text.replace("\x00", "").encode("utf-8", "replace").decode("utf-8")
