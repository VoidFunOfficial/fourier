"""Generate original tiny raster test cards using Python stdlib; no external assets."""
import json, math, struct, zlib, hashlib
from pathlib import Path
ROOT=Path(__file__).resolve().parent
entries=[
 ('awkward','尴尬到脚趾抠地 / awkward','尴尬 社死 awkward cringe'),
 ('confused','一脸疑惑 / confused cat','疑惑 看不懂 猫 confused cat question'),
 ('angry','老板又让我加班 / angry office','老板 加班 生气 office angry tired'),
 ('fine','强颜欢笑，假装没事 / this is fine','强颜欢笑 假装没事 崩溃 fine tired office'),
 ('choice','两个都不想选 / two buttons','纠结 二选一 choice dilemma two buttons'),
 ('sad','委屈到想哭 / sad','难过 委屈 sad crying'),
 ('success','终于搞定了 / success','成功 搞定 庆祝 success happy'),
 ('shocked','猫咪震惊 / surprised cat','猫 震惊 惊讶 shocked surprised cat'),
]
colors=[(114,105,209),(83,157,192),(210,94,91),(207,156,85),(108,167,125),(98,134,198),(145,184,78),(183,113,170)]
manifest=[]
for index,(name,title,tags) in enumerate(entries):
 w,h=320,240;pixels=[];color=colors[index]
 for y in range(h):
  row=bytearray([0])
  for x in range(w):
   dx,dy=x-160,y-118
   bg=(22+int(x/25),28+int(y/22),40+int(x/40))
   rgb=color if dx*dx+dy*dy<78*78 else bg
   if name in ('confused','shocked') and 35<y<95 and abs(abs(dx)-53)<(y-35)*.5:rgb=color
   # Expression eyes, mouth and white graphic border. These are original fixtures.
   if ((x-132)**2+(y-100)**2<6**2 or (x-188)**2+(y-100)**2<6**2): rgb=(20,24,32)
   if name in ('shocked','confused') and abs(math.hypot(dx,dy-25)-14)<3: rgb=(20,24,32)
   elif name in ('sad','angry') and abs(y-(139+(dx/6)**2))<2 and abs(dx)<26: rgb=(20,24,32)
   elif name not in ('shocked','confused','sad','angry') and abs(y-(149-(dx/5)**2))<2 and abs(dx)<26:rgb=(20,24,32)
   if name=='angry' and ((119<x<145 and abs(y-(83+(x-119)*.3))<2) or (175<x<201 and abs(y-(91-(x-175)*.3))<2)):rgb=(20,24,32)
   if name=='awkward' and 210<x<219 and 105<y<130:rgb=(180,223,242)
   if name=='choice' and ((x-52)**2+(y-199)**2<10**2 or (x-268)**2+(y-199)**2<10**2):rgb=(245,246,240)
   row.extend(rgb)
  pixels.append(bytes(row))
 def chunk(kind,data):return struct.pack('>I',len(data))+kind+data+struct.pack('>I',zlib.crc32(kind+data)&0xffffffff)
 raw=b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b''.join(pixels)))+chunk(b'IEND',b'')
 (ROOT/(name+'.png')).write_bytes(raw)
 ident='demo-'+name
 manifest.append({'id':ident,'source':'wechat','title':title,'image_url':'/assets/'+ident,'source_url':None,'width':w,'height':h,'origin_kind':'fixture','license':'CC0-1.0 (original demo graphic)','usage_rights':'demo_asset','safety':'not_flagged','tags':tags.split(),'content_sha256':hashlib.sha256(raw).hexdigest(),'file':name+'.png'})
(ROOT/'manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2),encoding='utf-8')
print('Generated',len(manifest),'original fixtures; no WeChat content was scraped')
