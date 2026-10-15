"""Read-only fixed-host HTTP client. No redirects, cookies, credential discovery or retry loops."""
import json
import socket
import urllib.request
import urllib.error
from urllib.parse import urlsplit
from .models import ProviderError

ALLOWED = {'api.imgflip.com', 'api.x.com', 'oauth.reddit.com', 'discord.com'}
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl): return None

class Http:
    def __init__(self, timeout=10, max_bytes=4_000_000):
        self.timeout, self.max_bytes = timeout, max_bytes
        self.opener = urllib.request.build_opener(NoRedirect)
    def get(self, url, headers=None):
        p = urlsplit(url)
        if p.scheme != 'https' or p.hostname not in ALLOWED or p.username or p.password or p.port not in (None,443):
            raise ProviderError('invalid_endpoint','Outbound endpoint is not allowed')
        request = urllib.request.Request(url, headers={'User-Agent':'FourierMemeSearch/1.0', 'Accept':'application/json', **(headers or {})})
        try:
            with self.opener.open(request, timeout=self.timeout) as response:
                raw = response.read(self.max_bytes + 1)
                if len(raw) > self.max_bytes: raise ProviderError('response_too_large','Upstream response exceeded size limit')
                data = json.loads(raw)
                if response.status == 202:
                    raise ProviderError('indexing','Upstream search is still indexing; try again later', int(data.get('retry_after', 5)))
                return data
        except urllib.error.HTTPError as exc:
            retry = exc.headers.get('Retry-After')
            retry = min(int(retry), 86400) if retry and retry.isdigit() else None
            code = {401:'unauthorized',403:'forbidden',429:'rate_limited'}.get(exc.code,'upstream_error')
            # Never echo upstream bodies/headers: they can contain secrets or reflected queries.
            raise ProviderError(code, f'Upstream HTTP {exc.code}; no bypass or automatic retry attempted', retry) from None
        except (socket.timeout, TimeoutError):
            raise ProviderError('timeout','Upstream timed out') from None
        except (urllib.error.URLError, OSError):
            raise ProviderError('network_error','Upstream could not be reached') from None
        except (ValueError, UnicodeError):
            raise ProviderError('invalid_response','Upstream returned invalid JSON') from None
