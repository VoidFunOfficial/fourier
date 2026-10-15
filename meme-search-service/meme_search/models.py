from __future__ import annotations
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode
import hashlib
import ipaddress

SOURCES = ('imgflip', 'x', 'reddit', 'discord', 'wechat')

def now(): return datetime.now(timezone.utc).isoformat()

def safe_url(value):
    if not isinstance(value, str): return None
    try:
        p = urlsplit(value)
        if p.scheme != 'https' or not p.hostname or p.username or p.password or p.port not in (None,443): return None
        host=p.hostname.lower().rstrip('.')
        if host=='localhost' or host.endswith(('.localhost','.local','.internal')): return None
        try:
            if not ipaddress.ip_address(host).is_global: return None
        except ValueError: pass
        return value
    except ValueError: return None

def canonical_url(value):
    p = urlsplit(value)
    # Remove only established tracking fields; preserve signed CDN query strings.
    query = [(k,v) for k,v in parse_qsl(p.query, keep_blank_values=True) if not k.startswith('utm_')]
    return urlunsplit((p.scheme.lower(), p.netloc.lower(), p.path, urlencode(sorted(query)), ''))

@dataclass
class Meme:
    id: str
    source: str
    title: str
    image_url: str
    source_url: str | None
    thumbnail_url: str | None = None
    width: int | None = None
    height: int | None = None
    media_type: str = 'image'
    origin_kind: str = 'live'
    license: str = 'unknown'
    usage_rights: str = 'not_verified'
    safety: str = 'unknown'
    tags: list[str] = field(default_factory=list)
    content_sha256: str | None = None
    score: float = 0
    matched_terms: list[str] = field(default_factory=list)
    retrieved_at: str = field(default_factory=now)
    provenance: list[dict] = field(default_factory=list)
    def to_dict(self):
        data = asdict(self)
        if not data['thumbnail_url']: data['thumbnail_url'] = self.image_url
        if not data['provenance']:
            data['provenance'] = [{'source': self.source, 'source_url': self.source_url, 'origin_kind': self.origin_kind}]
        return data
    def key(self):
        return self.content_sha256 or hashlib.sha256(canonical_url(self.image_url).encode()).hexdigest()

@dataclass
class Page:
    items: list[Meme] = field(default_factory=list)
    cursor: str | None = None
    status: str = 'ok'
    detail: str = ''
    retry_after: int | None = None
    def diagnostic(self):
        return {'status': self.status, 'detail': self.detail, 'retry_after': self.retry_after}

class ProviderError(Exception):
    def __init__(self, code, detail, retry_after=None):
        super().__init__(detail)
        self.code, self.detail, self.retry_after = code, detail, retry_after
