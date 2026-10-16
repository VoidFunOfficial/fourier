"""Group editorial shots into 14 native Scenes to fit Fourier evaluator concurrency."""
import json
from pathlib import Path
R=Path(__file__).resolve().parents[1];board=json.loads((R/'storyboard.json').read_text())
# A Scene is one complete argument, with locally sequenced visual components.
chunks=[('opening',0,5),('invitation',5,9),('language',9,14),('output',14,20),('variables',20,23),('conditions',23,28),('loop-model',28,32),('loop-output',32,34),('functions',34,39),('recap',39,41),('ai-generation',41,44),('ai-review',44,46),('practice',46,48),('system',48,49)]
index=[]
for n,(slug,a,b) in enumerate(chunks):
 sid=f's{n+1:02d}-{slug}';d=R/'sequences'/sid;d.mkdir(parents=True,exist_ok=True)
 shots=[]
 for s in board['scenes'][a:b]:
  shot=json.loads((R/'scenes'/s['id']/'timing.json').read_text());shots.append(shot)
 (d/'shots.json').write_text(json.dumps(shots,ensure_ascii=False,indent=2)+'\n')
 source='''import {Canvas,defineProject,Project,Timeline,ReactLayer,Subtitle,Video,Audio,Image} from '@fourier-video/sdk/project';
import shots from './shots.json';
export default defineProject(<Project id="ID" version="1.0" audioSampleRate={48000}>
<Canvas width={1920} height={1080} fps={30} background="#f4f0e7" colorSpace="sRGB"/>
<Timeline>{shots.flatMap((s,index)=>[
...s.cues.flatMap((cue,i)=>[<Subtitle preview key={cue.id} id={cue.id} {...(i>0?{after:s.cues[i-1]!.id}:index>0?{after:shots[index-1]!.cues.at(-1)!.id}:{at:'0f'})} duration={`${cue.durationFrames}f`} record={true} {...('recordSrc' in cue?{recordSrc:cue.recordSrc as string}:{})} content={cue.text} font="assets/fonts/heiti-subset.ttf" fontSize={40} lineHeight={1.3} color="#f9f7f1" align="center" verticalAlign="center" x={960} y={988} width="auto" height={78} maxLines={2} layer={20}/>,<Image preview key={`plate-${cue.id}`} id={`plate-${cue.id}`} with={cue.id} duration={`${cue.durationFrames}f`} src="assets/images/subtitle-plate.svg" fit="stretch" x={960} y={988} width={cue.plateWidth} height={88} layer={19}/>]),
!(s.family==='Archive' && ['intro','lab'].includes(s.variant)) && <ReactLayer preview key={`visual-${s.id}`} id={`visual-${s.id}`} with={s.cues[0]!.id} duration={`${s.durationFrames}f`} component={`scenes/${s.id}/Visual.tsx`} props={{beats:JSON.stringify(s.beats),seconds:s.durationFrames/30}} x={960} y={540} width={1920} height={1080} layer={0}/>,
s.family==='Archive' && ['intro','lab'].includes(s.variant) && <Image preview key={`crt-${s.id}`} id={`crt-${s.id}`} with={s.cues[0]!.id} duration={`${s.durationFrames}f`} src="assets/nailong-v5/class-monitor.png" fit="cover" x={960} y={540} width={1920} height={1080} layer={0}/>,
s.family==='Archive' && ['intro','lab'].includes(s.variant) && <Video preview key={`film-${s.id}`} id={`film-${s.id}`} with={s.cues[0]!.id} duration={`${s.durationFrames}f`} src="assets/video/water-experiment.mp4" sourceIn={s.variant==='intro'?'0s':'12s'} fit="cover" audio={false} loop x={954} y={347} width={650} height={450} layer={2}/>,
s.id==='01-archive-intro' && <ReactLayer preview key="montage" id="opening-montage" with={s.cues[0]!.id} duration="60f" component="components/OpeningMontage.tsx" x={960} y={540} width={1920} height={1080} layer={5}/>,
<Audio key={`swish-${s.id}`} id={`swish-${s.id}`} with={s.cues[0]!.id} duration="0.6s" src="assets/audio/whoosh.wav" sourceIn="0s" volume={0.13}/>,
...s.beats.filter(b=>[11,14,18,20,25,27,31,43,44,47,49,53,55,60,61,62,72,75,79,92,106,110,118,121,133,142,146,154,162,173,182,190,200,209,218,229,234,235,238,243,253,257,265,267,269,272,279,280,285,287,288,293,296,297].includes(b.paragraph)).map((b,i)=><Audio key={`click-${s.id}-${i}`} id={`click-${s.id}-${i}`} with={s.cues[0]!.id} offset={`${Math.round(b.start*30)}f`} duration="0.25s" src="assets/audio/click.wav" sourceIn="0s" volume={0.16}/>),
])}</Timeline></Project>);
'''.replace('id="ID"',f'id="{sid}"')
 (d/'main.tsx').write_text(source)
 index.append({'id':sid,'src':f'sequences/{sid}','durationFrames':sum(s['durationFrames'] for s in shots),'shots':[s['id'] for s in shots]})
(R/'sequences.json').write_text(json.dumps(index,ensure_ascii=False,indent=2)+'\n')
(R/'main.tsx').write_text('''import {Canvas,defineProject,Project,Timeline,Scene} from '@fourier-video/sdk/project';
import sequences from './sequences.json';
export default defineProject(<Project id="ai-coding-lesson-one" version="1.0" audioSampleRate={48000}>
<Canvas width={1920} height={1080} fps={30} background="#f4f0e7" colorSpace="sRGB"/>
<Timeline>{sequences.map((s,i)=><Scene preview key={s.id} id={s.id} src={s.src} {...(i===0?{at:'0f'}:{after:sequences[i-1]!.id})}/>)}</Timeline></Project>);
''')
print(len(index),'native Scenes with',len(board['scenes']),'editable visual shots')
