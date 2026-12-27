"""Minimal Supabase client: password login, token refresh and RPC calls."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

from .config import Credentials


class ApiError(Exception):
    """The server understood the request and rejected it."""


class Offline(Exception):
    """No answer, or a temporary server problem. Worth retrying later."""


class LoginRejected(Exception):
    """The worker's email or password is no longer accepted."""


class AccessRevoked(Exception):
    """The owner revoked this machine, or it was never registered."""


class StaleLease(Exception):
    """This execution is no longer the current one."""


class SupabaseClient:
    def __init__(self, credentials: Credentials, transport: httpx.AsyncBaseTransport | None = None):
        self._credentials = credentials
        self._http = httpx.AsyncClient(base_url=credentials.url, headers={"apikey": credentials.key},
                                       timeout=httpx.Timeout(30, connect=10), transport=transport)
        self._access_token = ""
        self._refresh_token = ""
        self._expires_at = 0.0
        self._lock = asyncio.Lock()

    async def close(self) -> None:
        await self._http.aclose()

    async def _send(self, method: str, path: str, **kwargs) -> httpx.Response:
        try:
            response = await self._http.request(method, path, **kwargs)
        except httpx.HTTPError as error:
            raise Offline(f"{type(error).__name__}: {error}") from error
        # 540 is what Supabase returns for a paused project.
        if response.status_code >= 500 or response.status_code in (408, 429):
            raise Offline(f"HTTP {response.status_code}")
        return response

    async def _authenticate(self, force: bool = False) -> None:
        async with self._lock:
            if not force and time.monotonic() < self._expires_at:
                return
            response = None
            if self._refresh_token:
                response = await self._send("POST", "/auth/v1/token", params={"grant_type": "refresh_token"},
                                            json={"refresh_token": self._refresh_token})
            if response is None or response.status_code >= 400:
                self._refresh_token = ""
                response = await self._send("POST", "/auth/v1/token", params={"grant_type": "password"},
                                            json={"email": self._credentials.email, "password": self._credentials.password})
            if response.status_code >= 400:
                raise LoginRejected("Supabase rejected the worker's email or password")
            body = response.json()
            self._access_token, self._refresh_token = body["access_token"], body["refresh_token"]
            self._expires_at = time.monotonic() + max(body.get("expires_in", 3600) * 0.8, 1)

    async def _request(self, method: str, path: str, **kwargs) -> Any:
        await self._authenticate()
        for attempt in (1, 2):
            response = await self._send(method, path, headers={"Authorization": f"Bearer {self._access_token}"}, **kwargs)
            if response.status_code == 401 and attempt == 1:
                await self._authenticate(force=True)
                continue
            break
        if response.status_code < 400:
            return response.json() if response.content else None
        try:
            body = response.json()
        except ValueError:
            body = {}
        message = body.get("message") or f"HTTP {response.status_code}"
        if message in ("worker_revoked", "worker_not_registered"):
            raise AccessRevoked(message)
        if message == "stale_lease":
            raise StaleLease(body.get("details") or message)
        raise ApiError(f"{path}: {message}")

    async def rpc(self, name: str, **args) -> Any:
        return await self._request("POST", f"/rest/v1/rpc/{name}", json=args)

    async def select(self, table: str, **params) -> list[dict]:
        return await self._request("GET", f"/rest/v1/{table}", params=params)
