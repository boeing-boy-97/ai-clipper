"""Dependency-free SSRF guards and privacy-safe IP truncation.

Inspired by OpenShorts `security_utils.py` and `ssrf_guard.py`.
Uses `ipaddress.is_global` (allowlist) rather than a denylist so carrier-grade NAT
(`100.64.0.0/10`), cloud metadata (`169.254.169.254`), link-local, loopback,
and IPv6-embedded IPv4 forms (`::ffff:a.b.c.d`, 6to4, Teredo, NAT64 `64:ff9b::/96`)
all fail closed.
"""
from __future__ import annotations

import contextlib
import ipaddress
import os
import socket
import threading
from typing import Iterator
from urllib.parse import urlparse

_NAT64 = ipaddress.ip_network("64:ff9b::/96")
_ALLOW_ENV = ("PROXY_URL", "STATIC_PROXY_URLS", "SSRF_ALLOW_HOSTS")

_state = threading.local()
_orig_getaddrinfo = socket.getaddrinfo
_install_lock = threading.Lock()
_installed = False


class UnsafeURLError(ValueError):
    """Raised when a URL fails scheme or public-address validation."""


class BlockedAddressError(socket.gaierror):
    """Raised during `guarded()` resolution when no resolved IP is globally routable."""


def truncate_ip(ip: str) -> str:
    """Truncate IPv4 to `/24` and IPv6 to `/48` for audit records without storing raw device IPs."""
    try:
        addr = ipaddress.ip_address((ip or "").strip().split("%", 1)[0])
    except ValueError:
        return "unknown"
    if addr.version == 4:
        return str(ipaddress.ip_network(f"{addr}/24", strict=False).network_address)
    return str(ipaddress.ip_network(f"{addr}/48", strict=False).network_address)


def is_public_ip(ip: str) -> bool:
    """Return True strictly for globally routable unicast IP addresses."""
    try:
        addr = ipaddress.ip_address(str(ip).split("%", 1)[0])
    except ValueError:
        return False
    if addr.version == 6:
        embedded = addr.ipv4_mapped or addr.sixtofour
        if embedded is None and addr.teredo:
            embedded = addr.teredo[1]
        if embedded is None and addr in _NAT64:
            embedded = ipaddress.IPv4Address(int(addr) & 0xFFFFFFFF)
        if embedded is not None and not is_public_ip(str(embedded)):
            return False
    return bool(addr.is_global) and not addr.is_multicast


def _host_of(item: str) -> str | None:
    s = item.strip()
    if not s:
        return None
    try:
        return urlparse(s if "://" in s else f"//{s}").hostname
    except ValueError:
        return None


def allowed_hosts() -> set[str]:
    hosts: set[str] = set()
    for var in _ALLOW_ENV:
        for item in os.environ.get(var, "").split(","):
            h = _host_of(item)
            if h:
                hosts.add(h.lower().rstrip("."))
    return hosts


def assert_public_url(url: str, *, resolve_dns: bool = True) -> str:
    """Validate that `url` uses http(s) and resolves exclusively to public unicast IPs."""
    if not url or not isinstance(url, str):
        raise UnsafeURLError("Empty URL")
    cleaned = url.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise UnsafeURLError(f"Unsupported URL scheme: {parsed.scheme!r}")
    host = (parsed.hostname or "").strip("[]").lower().rstrip(".")
    if not host:
        raise UnsafeURLError("URL has no host")
    if host in {"localhost"} or host.endswith(".local") or host.endswith(".internal"):
        raise UnsafeURLError(f"Blocked internal host: {host!r}")

    if host in allowed_hosts():
        return cleaned

    try:
        ipaddress.ip_address(host)
        is_literal = True
    except ValueError:
        is_literal = False

    if is_literal:
        if not is_public_ip(host):
            raise UnsafeURLError(f"Blocked non-public IP address: {host!r}")
        return cleaned

    if not resolve_dns:
        return cleaned

    try:
        infos = _orig_getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError as exc:
        raise UnsafeURLError(f"Could not resolve host {host!r}: {exc}") from exc
    if not infos:
        raise UnsafeURLError(f"Host {host!r} returned no addresses")
    for info in infos:
        ip_str = info[4][0]
        if not is_public_ip(ip_str):
            raise UnsafeURLError(f"Host {host!r} resolved to non-public IP {ip_str!r}")
    return cleaned


def _guarded_getaddrinfo(host, port, *args, **kwargs):
    infos = _orig_getaddrinfo(host, port, *args, **kwargs)
    if getattr(_state, "depth", 0) <= 0 or host is None:
        return infos
    name = host.decode() if isinstance(host, (bytes, bytearray)) else str(host)
    name = name.strip("[]").lower().rstrip(".")
    if not name or name in allowed_hosts():
        return infos
    public = [info for info in infos if is_public_ip(info[4][0])]
    if not public:
        raise BlockedAddressError(socket.EAI_NONAME, f"{name} does not resolve to a public address")
    return public


def install_socket_guard() -> None:
    """Wrap `socket.getaddrinfo` once per process; inactive outside `guarded()`."""
    global _installed
    with _install_lock:
        if _installed:
            return
        socket.getaddrinfo = _guarded_getaddrinfo
        _installed = True


@contextlib.contextmanager
def guarded() -> Iterator[None]:
    """Thread-local connect-time SSRF guard protecting redirect-following fetches."""
    install_socket_guard()
    _state.depth = getattr(_state, "depth", 0) + 1
    try:
        yield
    finally:
        _state.depth = max(0, getattr(_state, "depth", 1) - 1)
