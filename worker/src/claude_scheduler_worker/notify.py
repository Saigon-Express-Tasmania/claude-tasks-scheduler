"""Optional Telegram notifications, sent directly from this machine."""

from __future__ import annotations

import logging

import httpx

from .config import Credentials
from .redact import Redactor

log = logging.getLogger(__name__)


class Notifier:
    def __init__(self, credentials: Credentials, redact: Redactor, transport: httpx.AsyncBaseTransport | None = None):
        self._token, self._chat, self._redact, self._transport = credentials.telegram_token, credentials.telegram_chat_id, redact, transport

    @property
    def enabled(self) -> bool:
        return bool(self._token and self._chat)

    async def send(self, text: str) -> bool:
        """Never raises: a failed notification must not affect task execution."""
        if not self.enabled:
            return False
        try:
            async with httpx.AsyncClient(timeout=10, transport=self._transport) as http:
                response = await http.post(f"https://api.telegram.org/bot{self._token}/sendMessage", json={
                    "chat_id": self._chat, "text": self._redact(text)[:4000], "disable_web_page_preview": True})
            if response.status_code != 200:
                log.warning("Telegram rejected a notification: HTTP %s", response.status_code)
            return response.status_code == 200
        except Exception as error:  # the URL holds the token, so log only the type
            log.warning("Telegram notification failed: %s", type(error).__name__)
            return False
