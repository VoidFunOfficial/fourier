import argparse
import json
import os
import sys
from pathlib import Path
from .library import Library
from .models import Meme
from .providers import create_adapters
from .service import SearchService
from .server import Server, ROOT

def build(data_dir,demo=False,offline=False):
    fixtures=[]
    assets={}
    if demo:
        for row in json.loads((ROOT/'fixtures'/'manifest.json').read_text(encoding='utf-8')):
            path=ROOT/'fixtures'/row.pop('file')
            item=Meme(**row)
            fixtures.append(item)
            assets[item.id]=(path,'image/png')
    service=SearchService(create_adapters(os.environ,offline=offline or demo),Library(data_dir),fixtures)
    return service,assets

def main():
    if hasattr(sys.stdout, "reconfigure"): sys.stdout.reconfigure(encoding="utf-8")
    parser=argparse.ArgumentParser(description='Fourier natural-language meme search (local-first)')
    parser.add_argument('--data-dir',default=os.environ.get('MEME_DATA_DIR','./data'))
    sub=parser.add_subparsers(dest='command',required=True)
    serve=sub.add_parser('serve'); serve.add_argument('--port',type=int,default=8787); serve.add_argument('--demo',action='store_true'); serve.add_argument('--offline',action='store_true')
    search=sub.add_parser('search'); search.add_argument('query'); search.add_argument('--sources',default='imgflip,x,reddit,discord,wechat'); search.add_argument('--limit',type=int,default=12); search.add_argument('--demo',action='store_true'); search.add_argument('--offline',action='store_true')
    ingest=sub.add_parser('ingest'); ingest.add_argument('--root',required=True); ingest.add_argument('--manifest',required=True); ingest.add_argument('--rights-confirmed',action='store_true')
    args=parser.parse_args()
    if args.command=='ingest':
        count=Library(args.data_dir).ingest(args.root,json.loads(Path(args.manifest).read_text(encoding='utf-8')),rights_confirmed=args.rights_confirmed)
        print(json.dumps({'imported':count})); return
    service,assets=build(args.data_dir,args.demo,args.offline)
    if args.command=='search':
        print(json.dumps(service.search(args.query,args.sources.split(','),args.limit),ensure_ascii=False,indent=2)); return
    server=Server(('127.0.0.1',args.port),service,os.environ.get('MEME_API_KEY',''),assets)
    print(f'Fourier Meme Search: http://127.0.0.1:{server.server_port} ({"offline demo" if args.demo else "live/local"})',flush=True)
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally: server.server_close()

if __name__=='__main__': main()
