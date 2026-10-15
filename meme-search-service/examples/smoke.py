"""Standalone acceptance check. Offline default; --live makes one free public GET."""
import argparse,json,subprocess,sys,tempfile,time,urllib.request
from pathlib import Path
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from meme_search.http import Http
from meme_search.providers import Imgflip
from meme_search.query import normalize
from meme_search.models import ProviderError

def main():
 parser=argparse.ArgumentParser();parser.add_argument('--live',action='store_true');args=parser.parse_args()
 if args.live:
  try:
   page=Imgflip().search(normalize('choice confused cat this is fine'))
   print(json.dumps({'test':'public_imgflip','status':'passed','count':len(page.items),'sample':[x.to_dict() for x in page.items[:2]]},ensure_ascii=False,indent=2))
   return 0
  except ProviderError as e:
   print(json.dumps({'test':'public_imgflip','status':'blocked','code':e.code,'detail':e.detail,'note':'Check provider response and your execution environment network policy; no bypass attempted.'},indent=2));return 2
 with tempfile.TemporaryDirectory() as directory:
  process=subprocess.Popen([sys.executable,'-m','meme_search','--data-dir',directory,'serve','--demo','--port','0'],cwd=ROOT,stdout=subprocess.PIPE,text=True)
  try:
   line=process.stdout.readline().strip();base=line.split()[3]
   def get(path):
    with urllib.request.urlopen(base+path,timeout=10) as r:return r.status,r.read(),r.headers.get('Content-Type')
   status,raw,_=get('/health');assert status==200 and json.loads(raw)['mode']=='demo'
   request=urllib.request.Request(base+'/v1/search',data=json.dumps({'query':'老板又让我加班，假装没事','limit':1}).encode(),headers={'Content-Type':'application/json'})
   with urllib.request.urlopen(request) as response:data=json.load(response)
   assert data['results'] and all(x['origin_kind']=='fixture' for x in data['results'])
   status,raw,mime=get(data['results'][0]['image_url']);assert status==200 and raw.startswith(b'\x89PNG') and mime=='image/png'
   for path in ['/','/app.js','/style.css','/openapi.json','/v1/sources']:assert get(path)[0]==200
   print(json.dumps({'test':'offline_http_demo','status':'passed','asset_bytes':len(raw),'pagination':bool(data['next_cursor'])},indent=2));return 0
  finally:process.terminate();process.wait(timeout=10)
if __name__=='__main__':raise SystemExit(main())
