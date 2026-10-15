from __future__ import annotations
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import secrets
import threading
import time
from urllib.parse import urlencode
from .models import Page, ProviderError, SOURCES
from .query import normalize, relevance

class SearchError(ValueError):
    def __init__(self,code,message,status=400): super().__init__(message); self.code,self.status=code,status

@dataclass
class Session:
    plan: object
    sources: list[str]
    safe: bool
    created: float
    pending: list = field(default_factory=list)
    cursors: dict = field(default_factory=dict)
    pages: dict = field(default_factory=dict)
    seen: set = field(default_factory=set)
    diagnostics: dict = field(default_factory=dict)
    lock: object = field(default_factory=threading.Lock)

class SearchService:
    def __init__(self,adapters,library=None,fixtures=None,ttl=600,max_sessions=100,max_pages=5):
        self.adapters,self.library,self.fixtures=adapters,library,fixtures or []
        self.ttl,self.max_sessions,self.max_pages=ttl,max_sessions,max_pages
        self.sessions={}
        self.lock=threading.Lock()
    def sources(self):
        counts=self.library.count() if self.library else {}
        return [{'source':s,**self.adapters[s].info(),'local_items':counts.get(s,0)} for s in SOURCES]
    def _fetch(self,s,targets):
        def fetch(source):
            try: return source,self.adapters[source].search(s.plan,s.cursors.get(source),s.safe)
            except ProviderError as error: return source,Page(status=error.code,detail=error.detail,retry_after=error.retry_after)
            except Exception: return source,Page(status='adapter_error',detail='Adapter failed; check server-side implementation without exposing credentials')
        with ThreadPoolExecutor(max_workers=max(1,len(targets))) as executor:
            for source,page in executor.map(fetch,targets):
                s.pages[source]=s.pages.get(source,0)+1
                s.diagnostics[source]=page.diagnostic()
                if page.cursor and s.pages[source]<self.max_pages: s.cursors[source]=page.cursor
                else:
                    s.cursors.pop(source,None)
                    if page.cursor:
                        s.diagnostics[source]['pagination_limited']=True
                        s.diagnostics[source]['detail']+=' Per-search page budget reached.'
                s.pending.extend(page.items)
        self._rank(s)
    def _rank(self,s):
        merged={}
        for item in sorted(s.pending,key=lambda x:(-x.score,x.source,x.id)):
            key=item.key()
            if key in s.seen: continue
            if key in merged:
                target=merged[key]
                if not target.provenance: target.provenance=target.to_dict()['provenance']
                for entry in item.to_dict()['provenance']:
                    if entry not in target.provenance: target.provenance.append(entry)
            else: merged[key]=item
        s.pending=list(merged.values())
    def search(self,query,sources=None,limit=12,cursor=None,safe=True):
        if not isinstance(query,str): raise SearchError('invalid_query','query must be a string')
        try: plan=normalize(query)
        except ValueError as error: raise SearchError('invalid_query',str(error)) from None
        if not isinstance(limit,int) or isinstance(limit,bool) or not 1<=limit<=50: raise SearchError('invalid_limit','limit must be an integer from 1 to 50')
        if not isinstance(safe,bool): raise SearchError('invalid_safe','safe must be a boolean')
        sources=list(SOURCES) if sources is None else sources
        if not isinstance(sources,list) or not sources or len(sources)>len(SOURCES) or any(x not in SOURCES for x in sources) or len(set(sources))!=len(sources):
            raise SearchError('invalid_sources','sources must be a nonempty list of unique supported sources')
        if cursor is not None and (not isinstance(cursor,str) or len(cursor)>100): raise SearchError('invalid_cursor','Invalid cursor')
        with self.lock:
            stamp=time.monotonic()
            self.sessions={k:v for k,v in self.sessions.items() if stamp-v.created < self.ttl}
            if cursor:
                s=self.sessions.pop(cursor,None)  # Single-use cursors prevent duplicate pagination and race replays.
                if s is None: raise SearchError('expired_cursor','Cursor expired, was consumed, or is unknown; start a new search',410)
                if s.plan.original!=query or s.sources!=sources or s.safe!=safe:
                    self.sessions[cursor]=s
                    raise SearchError('cursor_mismatch','Keep query, source order and safe unchanged when paging')
            else:
                s=Session(plan,sources,safe,stamp)
        with s.lock:
            if not cursor:
                if self.library: s.pending.extend(self.library.search(plan,sources,safe))
                for item in self.fixtures:
                    if item.source not in sources or (safe and item.safety=='flagged'): continue
                    import copy
                    item=copy.deepcopy(item)
                    item.score,item.matched_terms=relevance(plan,item.title+' '+' '.join(item.tags))
                    if item.score>0: s.pending.append(item)
                self._fetch(s,sources)
            elif not s.pending and s.cursors:
                self._fetch(s,list(s.cursors))
            page=s.pending[:limit]
            s.pending=s.pending[limit:]
            s.seen.update(x.key() for x in page)
            more=bool(s.pending or s.cursors)
            next_cursor=None
            if more:
                next_cursor=secrets.token_urlsafe(24)
                with self.lock:
                    if len(self.sessions)>=self.max_sessions:
                        del self.sessions[min(self.sessions,key=lambda k:self.sessions[k].created)]
                    self.sessions[next_cursor]=s
            links=[]
            if 'x' in sources: links.append({'source':'x','kind':'manual_search_link','url':'https://x.com/search?'+urlencode({'q':plan.original+' filter:images','f':'image'})})
            if 'reddit' in sources: links.append({'source':'reddit','kind':'manual_search_link','url':'https://www.reddit.com/search/?'+urlencode({'q':plan.original})})
            return {'query':plan.to_dict(),'results':[x.to_dict() for x in page], 'next_cursor':next_cursor,
                'sources':s.diagnostics,'partial':any(x['status'] not in ('ok','local_only','offline') for x in s.diagnostics.values()),
                'mode':'demo' if self.fixtures else 'live_and_local','manual_search_links':links,
                'pagination':{'ranking':'per fetched batch, not global relevance','cursor_ttl_seconds':self.ttl,'max_pages_per_source':self.max_pages},
                'notices':['Unknown image rights require separate permission before publication.',
                    'safe=true filters known provider flags; it is not an image safety classifier.',
                    'Manual search links are navigation aids, not retrieved image results.']}
