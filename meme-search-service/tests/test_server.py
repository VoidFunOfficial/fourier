import json,tempfile,threading,unittest,urllib.request,urllib.error
from meme_search.__main__ import build
from meme_search.server import Server

class ServerTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();service,assets=build(self.tmp.name,demo=True)
  self.server=Server(('127.0.0.1',0),service,api_key='test-only-key',demo_assets=assets)
  self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()
  self.base='http://127.0.0.1:'+str(self.server.server_port)
 def tearDown(self):self.server.shutdown();self.server.server_close();self.thread.join();self.tmp.cleanup()
 def request(self,path,body=None,headers=None,key=True):
  h={'Authorization':'Bearer test-only-key'} if key else {}
  h.update(headers or {})
  data=None if body is None else json.dumps(body).encode()
  if data is not None:h.setdefault('Content-Type','application/json')
  try:
   with urllib.request.urlopen(urllib.request.Request(self.base+path,data=data,headers=h)) as r:return r.status,r.read(),r.headers
  except urllib.error.HTTPError as e:return e.code,e.read(),e.headers
 def test_demo_and_static_assets(self):
  for path in ('/','/app.js','/style.css','/health','/openapi.json','/v1/sources'):self.assertEqual(self.request(path)[0],200)
  status,raw,headers=self.request('/v1/search',{'query':'假装没事','limit':1})
  data=json.loads(raw);self.assertEqual(status,200);self.assertEqual(data['mode'],'demo')
  item=data['results'][0];self.assertEqual(item['origin_kind'],'fixture')
  status,raw,headers=self.request(item['image_url']);self.assertEqual(status,200);self.assertTrue(raw.startswith(b'\x89PNG'))
  self.assertIn("frame-ancestors 'none'",headers['Content-Security-Policy'])
 def test_authentication(self):
  self.assertEqual(self.request('/v1/sources',key=False)[0],401)
  self.assertEqual(self.request('/assets/demo-fine',key=False)[0],401)
  self.assertEqual(self.request('/',key=False)[0],200)
 def test_invalid_and_cross_origin(self):
  self.assertEqual(self.request('/health',headers={'Origin':'https://evil.example'})[0],403)
  self.assertEqual(self.request('/v1/search?q=cat',headers={'Sec-Fetch-Site':'cross-site'})[0],403)
  self.assertEqual(self.request('/health',headers={'Host':'evil.example'})[0],403)
  self.assertEqual(self.request('/v1/search',{'query':'test'},headers={'Content-Type':'text/plain'})[0],415)
  self.assertEqual(self.request('/v1/search',{'query':'','limit':0})[0],400)
  self.assertEqual(self.request('/v1/search',{'query':'hi','unknown':True})[0],400)
  self.assertEqual(self.request('/assets/../../.env')[0],404)
 def test_get_query_and_cursor(self):
  status,raw,_=self.request('/v1/search?q=office&limit=1');data=json.loads(raw)
  self.assertEqual(status,200);self.assertIsNotNone(data['next_cursor'])
  status,raw,_=self.request('/v1/search',{'query':'office','limit':1,'cursor':data['next_cursor']})
  self.assertEqual(status,200)
  self.assertNotEqual(json.loads(raw)['results'][0]['id'],data['results'][0]['id'])
  self.assertEqual(self.request('/v1/search',{'query':'office','cursor':data['next_cursor']})[0],410)

 def test_live_http_requires_service_key(self):
  from meme_search.providers import X
  service,_=build(self.tmp.name,demo=True)
  service.adapters['x']=X('synthetic-not-live')
  with self.assertRaisesRegex(ValueError,'MEME_API_KEY'):
   Server(('127.0.0.1',0),service)

 def test_nonascii_authorization_is_rejected_without_crashing(self):
  self.assertEqual(self.request('/v1/sources',headers={'Authorization':'Bearer café'},key=False)[0],401)
  service,_=build(self.tmp.name,demo=True)
  with self.assertRaisesRegex(ValueError,'ASCII'):
   Server(('127.0.0.1',0),service,api_key='非ASCII')
