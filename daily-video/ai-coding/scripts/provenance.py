from pathlib import Path
import hashlib,json
from active_inputs import active_inputs
R=Path(__file__).resolve().parents[1]
entries=[]
def add(file,source,kind,notes=''):
 p=R/file;entries.append({'file':file,'source':source,'kind':kind,'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'notes':notes})
for file,part in [('water-experiment.mp4',1)]:add('assets/video/'+file,f'https://www.bilibili.com/video/BV1A94y1H7rc/?p={part}','bilibili-download','仅本片实验教学评论引用；未推定第三方素材授权。')
for file,url in [('drake.jpg','https://imgflip.com/memetemplate/181913649'),('two-buttons.jpg','https://imgflip.com/memetemplate/87743020'),('disaster-girl.jpg','https://imgflip.com/memetemplate/97984')]:add('assets/memes/'+file,url,'public-meme-template','来源及检索见 search-results.json；授权状态未确定。')
for item in json.loads((R/'assets/memes/search-v3.json').read_text())['results']:
 add(item['file'],item['source_url'],'public-meme-template-v3',item['purpose']+'；现有 meme_search 检索，见 search-v3.json。')
for file in ['crt.png','confused-duck.png','function-machine.png','software-city.png']:add('assets/images/'+file,'image_gen','generated-image','内置生图；提示词见 image-prompts.json。')
for item in json.loads((R/'assets/generated/prompts.json').read_text()):
 add(item['file'],'built-in image_gen','generated-image-v3','本轮独立生成，原始完整提示词见 assets/generated/prompts.json。')
for item in json.loads((R/'assets/nailong/prompts.json').read_text())['assets']:
 add(item['file'],'built-in image_gen; user-supplied Nailong identity references','generated-nailong-v4','原创大学生情境和姿势；完整提示词见 assets/nailong/prompts.json。')
for item in json.loads((R/'assets/nailong-v5/prompts.json').read_text())['assets']:
 add(item['file'],'built-in image_gen; user-supplied Nailong identity references','generated-nailong-v5','本轮新绘制；完整提示词见 assets/nailong-v5/prompts.json。')
for file in ['shock.png','laugh.png','thumbs-up.png']:
 add('assets/nailong/references/'+file,'user-supplied screenshot','character-reference','仅用于角色外观参考，不直接插入成片。')
add('assets/images/archive-frame.png','assets/video/water-experiment.mp4 @ 00:18','video-still')
add('assets/images/subtitle-plate.svg','project source','authored-vector','字幕实色底板；宽度随字形度量，原生 Image 跟随 Subtitle 的 with 依赖。')
for file,src in [('heiti-subset.ttf','方正黑体简体.ttf'),('song-subset.ttf','方正书宋简体.ttf'),('montserrat-subset.ttf','Montserrat-Medium.ttf')]:add('assets/fonts/'+file,'assets/fonts/'+src,'font-subset','fontTools 字符子集，覆盖原文及本片画面字符。')
for file in ['方正黑体简体.ttf','方正书宋简体.ttf','Montserrat-Medium.ttf']:add('assets/fonts/'+file,'../fonts/'+file,'user-supplied-font')
for file,src in [('whoosh.wav','woosh.mp3'),('click.wav','click_sfx.mp3')]:add('assets/audio/'+file,'../../example-ad-apple/assets/audio/sources/'+src,'reused-project-audio','截短、补齐长度并淡出。')
active_paths,_=active_inputs()
for entry in entries:
 entry['activeInV5']=(R/entry['file']).resolve() in active_paths
 if not entry['activeInV5']:entry['notes']+=' v5 未引用，保留作为旧版来源记录或角色参考。'
(R/'assets/sources.json').write_text(json.dumps(entries,ensure_ascii=False,indent=2)+'\n')
