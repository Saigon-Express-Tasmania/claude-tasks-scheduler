"""Local configuration. Nothing in here can be changed from the cloud."""

from __future__ import annotations

import json
import os
import re
import stat
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_CONFIG_DIR = Path("~/.config/claude-scheduler").expanduser()
DEFAULT_STATE_DIR = Path("~/.local/state/claude-scheduler").expanduser()

# Tools that run without asking in the "restricted" profile. Everything else is denied.
DEFAULT_RESTRICTED_TOOLS = [
    "Read", "Edit", "Write", "Glob", "Grep", "TodoWrite",
    "Bash(git status *)", "Bash(git diff *)", "Bash(git log *)", "Bash(ls *)",
    "Bash(npm test *)", "Bash(npm run *)", "Bash(npm ci *)", "Bash(npm install *)",
    "Bash(node --test *)", "Bash(npx tsc *)", "Bash(pytest *)", "Bash(python -m pytest *)", "Bash(python3 -m pytest *)",
    "Bash(cargo build *)", "Bash(cargo test *)", "Bash(go build *)", "Bash(go test *)", "Bash(make *)",
]


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class AllowedProject:
    path: Path
    allow_trusted: bool = False
    test_commands: tuple[str, ...] = ()
    any_test_command: bool = False

    def allows_test(self, command: str) -> bool:
        return self.any_test_command or command in self.test_commands


@dataclass
class Credentials:
    url: str
    key: str
    email: str
    password: str
    telegram_token: str = ""
    telegram_chat_id: str = ""

    def secrets(self) -> list[str]:
        return [s for s in (self.password, self.key, self.telegram_token) if s]


@dataclass
class Config:
    config_dir: Path = DEFAULT_CONFIG_DIR
    state_dir: Path = DEFAULT_STATE_DIR
    claude_command: str = "claude"
    # Any directory, test command and permission profile. Only this machine can turn it on.
    full_access: bool = False
    projects: list[AllowedProject] = field(default_factory=list)
    restricted_tools: list[str] = field(default_factory=lambda: list(DEFAULT_RESTRICTED_TOOLS))
    # Seconds, all configurable in config.toml.
    idle_seconds: float = 30
    near_seconds: float = 12
    running_seconds: float = 10
    heartbeat_seconds: float = 60
    backoff_max_seconds: float = 300
    log_upload_seconds: float = 15
    lease_seconds: int = 600
    cancel_grace_seconds: float = 20
    # Claude may finish background work for up to 10 minutes after its result.
    exit_grace_seconds: float = 660
    test_timeout_minutes: float = 30
    log_chunk_bytes: int = 32000
    tool_output_chars: int = 600
    local_log_retention_days: int = 90


SETTINGS = {
    "worker": {"state_dir": Path, "claude_command": str, "full_access": bool},
    "polling": {"idle_seconds": float, "near_seconds": float, "running_seconds": float, "heartbeat_seconds": float,
                "backoff_max_seconds": float},
    "logs": {"log_upload_seconds": float, "log_chunk_bytes": int, "tool_output_chars": int, "local_log_retention_days": int},
    "execution": {"lease_seconds": int, "cancel_grace_seconds": float, "exit_grace_seconds": float,
                  "test_timeout_minutes": float, "restricted_tools": list},
}


def load_config(config_dir: Path = DEFAULT_CONFIG_DIR) -> Config:
    config = Config(config_dir=config_dir)
    path = config_dir / "config.toml"
    if not path.exists():
        return config
    try:
        data = tomllib.loads(path.read_text())
    except tomllib.TOMLDecodeError as error:
        raise ConfigError(f"{path}: {error}") from error
    for section, values in data.items():
        if section == "projects":
            continue
        if section not in SETTINGS:
            raise ConfigError(f"{path}: unknown section [{section}]")
        for key, value in values.items():
            kind = SETTINGS[section].get(key)
            if kind is None:
                raise ConfigError(f"{path}: unknown setting {section}.{key}")
            if kind is bool and not isinstance(value, bool):
                raise ConfigError(f"{path}: {section}.{key} must be true or false")
            if kind in (int, float) and (isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0):
                raise ConfigError(f"{path}: {section}.{key} must be a positive number")
            setattr(config, key, Path(value).expanduser() if kind is Path else kind(value))
    config.log_chunk_bytes = min(config.log_chunk_bytes, 60000)  # the database rejects chunks above 64 KB
    for entry in data.get("projects", []):
        if not isinstance(entry.get("path"), str) or not entry["path"].startswith("/"):
            raise ConfigError(f"{path}: every [[projects]] entry needs an absolute path")
        config.projects.append(AllowedProject(
            Path(entry["path"]), entry.get("allow_trusted") is True, tuple(entry.get("test_commands", []))))
    return config


def add_project(config_dir: Path, path: Path, allow_trusted: bool, test_commands: list[str]) -> None:
    """Append one [[projects]] block. JSON strings are valid TOML basic strings."""
    config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    block = f"\n[[projects]]\npath = {json.dumps(str(path))}\nallow_trusted = {'true' if allow_trusted else 'false'}\n"
    block += f"test_commands = {json.dumps(test_commands)}\n"
    with open(config_dir / "config.toml", "a", encoding="utf-8") as file:
        file.write(block)


def set_full_access(config_dir: Path, enabled: bool) -> None:
    """Change one line of config.toml and keep everything else, including comments."""
    config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = config_dir / "config.toml"
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    line = f"full_access = {'true' if enabled else 'false'}"
    for pattern, replacement in ((r"^[ \t]*full_access[ \t]*=.*$", line), (r"^[ \t]*\[worker\].*$", rf"\g<0>\n{line}")):
        text, changed = re.subn(pattern, replacement, text, count=1, flags=re.M)
        if changed:
            break
    else:
        text = f"[worker]\n{line}\n\n{text}"
    path.write_text(text, encoding="utf-8")
    if load_config(config_dir).full_access is not enabled:
        raise ConfigError(f"Could not change the setting. Set full_access under [worker] in {path} yourself.")


def load_credentials(config_dir: Path = DEFAULT_CONFIG_DIR) -> Credentials:
    path = config_dir / "credentials.env"
    if not path.exists():
        raise ConfigError(f"{path} does not exist. Run `claude-scheduler-worker configure`.")
    info = path.stat()
    if stat.S_IMODE(info.st_mode) & 0o077 or info.st_uid != os.getuid():
        raise ConfigError(f"{path} must belong to you and be private. Run: chmod 600 {path}")
    values = {}
    for line in path.read_text().splitlines():
        if line.strip() and not line.lstrip().startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip()
    missing = [k for k in ("SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "WORKER_EMAIL", "WORKER_PASSWORD") if not values.get(k)]
    if missing:
        raise ConfigError(f"{path} is missing: {', '.join(missing)}")
    credentials = Credentials(values["SUPABASE_URL"].rstrip("/"), values["SUPABASE_PUBLISHABLE_KEY"], values["WORKER_EMAIL"],
                              values["WORKER_PASSWORD"], values.get("TELEGRAM_BOT_TOKEN", ""), values.get("TELEGRAM_CHAT_ID", ""))
    check_credentials(credentials)
    return credentials


def check_credentials(credentials: Credentials) -> None:
    url = urlsplit(credentials.url)
    if not url.hostname or not (url.scheme == "https" or url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost")):
        raise ConfigError("SUPABASE_URL must start with https://")
    if credentials.key.startswith("sb_secret_") or _jwt_role(credentials.key) == "service_role":
        raise ConfigError("SUPABASE_PUBLISHABLE_KEY contains a secret key. Workers must only use the publishable key.")


def save_credentials(config_dir: Path, credentials: Credentials) -> Path:
    check_credentials(credentials)
    config_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(config_dir, 0o700)
    path = config_dir / "credentials.env"
    temporary = path.with_suffix(".tmp")
    temporary.unlink(missing_ok=True)
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as file:
        file.write(f"SUPABASE_URL={credentials.url}\nSUPABASE_PUBLISHABLE_KEY={credentials.key}\n"
                   f"WORKER_EMAIL={credentials.email}\nWORKER_PASSWORD={credentials.password}\n"
                   f"TELEGRAM_BOT_TOKEN={credentials.telegram_token}\nTELEGRAM_CHAT_ID={credentials.telegram_chat_id}\n")
    os.replace(temporary, path)
    return path


def _jwt_role(key: str) -> str | None:
    import base64

    try:
        payload = key.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("role")
    except (IndexError, ValueError):
        return None
