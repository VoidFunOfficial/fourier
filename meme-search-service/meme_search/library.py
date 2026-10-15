"""Local, opt-in asset index. Never crawls chat histories or fetches remote images."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
from dataclasses import asdict
from .models import Meme, SOURCES, safe_url
from .query import relevance

MIME = {'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp'}
MAX_FILE = 10 * 1024 * 1024

def file_type(raw):
    if raw.startswith(b'\x89PNG\r\n\x1a\n'): return '.png'
    if raw.startswith(b'\xff\xd8\xff'): return '.jpg'
    if raw.startswith((b'GIF87a',b'GIF89a')): return '.gif'
    if raw[:4]==b'RIFF' and raw[8:12]==b'WEBP': return '.webp'
    raise ValueError('Only PNG/JPEG/GIF/WebP raster images are accepted')

class Library:
    def __init__(self, root):
        self.root=Path(root).resolve()
        self.assets=self.root/'assets'
        self.assets.mkdir(parents=True,exist_ok=True)
        self.db=self.root/'index.sqlite3'
        with self.connect() as db:
            db.execute('CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL, metadata TEXT NOT NULL)')
    def connect(self): return sqlite3.connect(self.db,timeout=10)
    def count(self):
        with self.connect() as db:
            return dict(db.execute('SELECT source, count(*) FROM assets GROUP BY source'))
    def ingest(self, root, manifest, *, rights_confirmed=False):
        if not rights_confirmed: raise ValueError('Confirm that you have permission to index and use these files')
        root=Path(root).resolve(strict=True)
        if not isinstance(manifest,list) or len(manifest)>10000: raise ValueError('Manifest must be an array of at most 10000 items')
        staged=[]
        for row in manifest:
            if not isinstance(row,dict): raise ValueError('Each manifest item must be an object')
            source=row.get('source','wechat')
            if source not in SOURCES: raise ValueError('Invalid source')
            path=(root/str(row.get('file',''))).resolve(strict=True)
            if not path.is_relative_to(root) or not path.is_file(): raise ValueError('Image path escapes the supplied library root')
            if path.stat().st_size>MAX_FILE: raise ValueError('Image exceeds 10 MiB')
            raw=path.read_bytes()
            ext=file_type(raw)
            sha=hashlib.sha256(raw).hexdigest()
            ident=hashlib.sha256((source+':'+sha).encode()).hexdigest()
            title=row.get('title') or path.stem
            tags=row.get('tags',[])
            if not isinstance(title,str) or len(title)>1000 or not isinstance(tags,list) or len(tags)>100 or any(not isinstance(x,str) or len(x)>200 for x in tags):
                raise ValueError('Invalid title or tags')
            source_url=row.get('source_url')
            if source_url is not None and not safe_url(source_url): raise ValueError('source_url must be HTTPS or null')
            license_value=row.get('license','unknown')
            if not isinstance(license_value,str) or len(license_value)>200: raise ValueError('Invalid license')
            safety=row.get('safety','unknown')
            if safety not in ('unknown','not_flagged','flagged'): raise ValueError('Invalid safety value')
            meme=Meme(ident,source,title,'/assets/'+ident,source_url,
                origin_kind='local_import',license=license_value,usage_rights='user_asserted',tags=list(dict.fromkeys(tags+[path.stem])),content_sha256=sha,safety=safety)
            staged.append((ident,source,sha+ext,json.dumps(asdict(meme),ensure_ascii=False),raw))
        # Validation completes before any index mutation. Existing identical assets
        # retain the same stable URL and metadata is updated atomically in SQLite.
        with self.connect() as db:
            for ident,source,filename,metadata,raw in staged:
                target=self.assets/filename
                if not target.exists():
                    temp=self.assets/(filename+'.tmp.'+os.urandom(5).hex())
                    temp.write_bytes(raw)
                    os.replace(temp,target)
                db.execute('INSERT OR REPLACE INTO assets VALUES (?,?,?,?)',(ident,source,filename,metadata))
        return len(staged)
    def search(self,plan,sources,safe=True):
        items=[]
        with self.connect() as db:
            rows=db.execute('SELECT metadata FROM assets WHERE source IN ('+','.join('?'*len(sources))+')',sources)
            for (raw,) in rows:
                item=Meme(**json.loads(raw))
                if safe and item.safety=='flagged': continue
                item.score,item.matched_terms=relevance(plan,item.title+' '+' '.join(item.tags))
                if item.score>0: items.append(item)
        return sorted(items,key=lambda x:(-x.score,x.id))[:1000]
    def asset(self,ident):
        with self.connect() as db:
            row=db.execute('SELECT path FROM assets WHERE id=?',(ident,)).fetchone()
        if not row: return None
        path=(self.assets/row[0]).resolve()
        if not path.is_relative_to(self.assets.resolve()) or not path.is_file(): return None
        return path,MIME.get(path.suffix,'application/octet-stream')
