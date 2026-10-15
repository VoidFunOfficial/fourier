from __future__ import annotations
import hmac
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import threading
from urllib.parse import urlsplit, parse_qs
from .service import SearchError

ROOT=Path(__file__).resolve().parent.parent
class Server(ThreadingHTTPServer):
    daemon_threads=True
    allow_reuse_address=True
    def __init__(self,address,service,api_key='',demo_assets=None):
        if api_key and (not api_key.isascii() or any(ord(c)<33 or ord(c)>126 for c in api_key)):
            raise ValueError('MEME_API_KEY must contain printable ASCII without spaces')
        if not api_key and any(service.adapters[name].info().get('status')=='ready' for name in ('x','reddit','discord')):
            raise ValueError('MEME_API_KEY is required when credentialed providers are enabled on the HTTP server')
        self.service,self.api_key,self.demo_assets=service,api_key,demo_assets or {}
        self.slots=threading.BoundedSemaphore(8)
        super().__init__(address,Handler)

class Handler(BaseHTTPRequestHandler):
    server_version='FourierMemeSearch/1.0'
    def setup(self):
        super().setup()
        self.connection.settimeout(15)
    def log_message(self,*args): pass  # Avoid logging user queries or bearer tokens.
    def send_data(self,status,body,mime='application/json; charset=utf-8'):
        if not isinstance(body,bytes): body=json.dumps(body,ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(body)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('Content-Security-Policy',"default-src 'self'; img-src 'self' https: blob:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)
    def authorize(self):
        if self.headers.get('Sec-Fetch-Site') == 'cross-site':
            self.send_data(403,{'error':{'code':'cross_site','message':'Cross-site browser requests are disabled'}}); return False
        port=self.server.server_address[1]
        allowed={f'127.0.0.1:{port}',f'localhost:{port}'}
        if self.headers.get('Host') not in allowed:
            self.send_data(403,{'error':{'code':'invalid_host','message':'Use the loopback server URL'}}); return False
        origin=self.headers.get('Origin')
        if origin and origin not in {'http://'+host for host in allowed}:
            self.send_data(403,{'error':{'code':'cross_origin','message':'Cross-origin access is disabled'}}); return False
        # Static shell has no data; API and indexed assets share the same auth gate.
        if self.server.api_key and not hmac.compare_digest(self.headers.get('Authorization','').encode('utf-8'), ('Bearer '+self.server.api_key).encode('utf-8')):
            if urlsplit(self.path).path not in ('/','/app.js','/style.css'):
                self.send_data(401,{'error':{'code':'unauthorized','message':'Bearer authorization is required'}}); return False
        return True
    def do_OPTIONS(self): self.send_data(405,{'error':{'code':'method_not_allowed','message':'Cross-origin access is disabled'}})
    def do_POST(self):
        if not self.authorize(): return
        if urlsplit(self.path).path!='/v1/search': self.send_data(404,{'error':{'code':'not_found'}}); return
        if self.headers.get_content_type()!='application/json': self.send_data(415,{'error':{'code':'content_type','message':'Use application/json'}}); return
        try:
            length=int(self.headers.get('Content-Length','0'))
            if length<=0 or length>16384: raise SearchError('body_size','JSON body must be 1–16384 bytes',413)
            request=json.loads(self.rfile.read(length))
            if not isinstance(request,dict): raise SearchError('invalid_request','JSON body must be an object')
            if set(request)-{'query','sources','limit','cursor','safe'}: raise SearchError('unknown_field','Unknown request fields')
            self.search(request)
        except SearchError as error: self.send_data(error.status,{'error':{'code':error.code,'message':str(error)}})
        except (ValueError,UnicodeError): self.send_data(400,{'error':{'code':'invalid_json','message':'Invalid JSON body'}})
    def do_GET(self):
        if not self.authorize(): return
        parsed=urlsplit(self.path)
        if parsed.path in ('/','/app.js','/style.css'):
            name={'/':'index.html','/app.js':'app.js','/style.css':'style.css'}[parsed.path]
            mime={'/':'text/html; charset=utf-8','/app.js':'text/javascript; charset=utf-8','/style.css':'text/css; charset=utf-8'}[parsed.path]
            self.send_data(200,(ROOT/'web'/name).read_bytes(),mime)
        elif parsed.path=='/health': self.send_data(200,{'status':'ok','version':'1.0.0','mode':'demo' if self.server.demo_assets else 'live_and_local'})
        elif parsed.path=='/v1/sources': self.send_data(200,{'sources':self.server.service.sources()})
        elif parsed.path=='/openapi.json': self.send_data(200,(ROOT/'docs'/'openapi.json').read_bytes())
        elif parsed.path=='/v1/search':
            try:
                values=parse_qs(parsed.query)
                get=lambda key,default=None:values.get(key,[default])[0]
                if get('safe','true') not in ('true','false'): raise SearchError('invalid_safe','safe must be true or false')
                self.search({'query':get('q',get('query','')),'sources':get('sources').split(',') if get('sources') else None,
                    'limit':int(get('limit','12')),'cursor':get('cursor'),'safe':get('safe','true')=='true'})
            except SearchError as error: self.send_data(error.status,{'error':{'code':error.code,'message':str(error)}})
            except ValueError: self.send_data(400,{'error':{'code':'invalid_request','message':'Invalid query parameters'}})
        elif parsed.path.startswith('/assets/'):
            ident=parsed.path.removeprefix('/assets/')
            asset=self.server.service.library.asset(ident) if self.server.service.library else None
            if not asset: asset=self.server.demo_assets.get(ident)
            if not asset: self.send_data(404,{'error':{'code':'asset_not_found'}})
            else: self.send_data(200,asset[0].read_bytes(),asset[1])
        else: self.send_data(404,{'error':{'code':'not_found'}})
    def search(self,request):
        if not self.server.slots.acquire(blocking=False):
            self.send_data(429,{'error':{'code':'busy','message':'Too many concurrent searches'}}); return
        try:
            response=self.server.service.search(request.get('query',''),request.get('sources'),request.get('limit',12),request.get('cursor'),request.get('safe',True))
            self.send_data(200,response)
        finally: self.server.slots.release()
