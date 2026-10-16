/** Native recording preparation, source extraction and Fourier export. */
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {prepareSubtitleRecording} from '../../../fourier-render-engine/src/subtitle-recording.ts';
const root=resolve(import.meta.dir,'..');
const repo=resolve(root,'../..');
await mkdir(join(root,'audio/recordings'),{recursive:true});
const mapping:Record<string,string>=JSON.parse(await readFile(join(root,'audio/recordings.json'),'utf8'));
for(const file of await readdir(join(root,'audio/recordings'))){
 const m=/^(p\d{3}-\d{2})\.(webm|wav|m4a|mp3|ogg)$/i.exec(file);if(m)mapping[m[1]!]=`audio/recordings/${file}`;
}
const timing:Record<string,number>={};
for(const [id,file] of Object.entries(mapping)){
 const artifact=await prepareSubtitleRecording(join(root,file),join(root,'.recording-cache'));
 timing[id]=Math.ceil(artifact.samples/artifact.sampleRate*30);
}
await writeFile(join(root,'audio/recordings.json'),JSON.stringify(mapping,null,2)+'\n');
await writeFile(join(root,'audio/recording-timing.json'),JSON.stringify(timing,null,2)+'\n');
for(const step of ['author.py','materialize.py','sequences.py']){
 const child=Bun.spawn(['python3',join(root,'scripts',step)],{cwd:repo,stdout:'inherit',stderr:'inherit'});
 if(await child.exited)process.exit(1);
}
const board=JSON.parse(await readFile(join(root,'storyboard.json'),'utf8'));
const stamp=(n:number)=>{const ms=Math.round(n/30*1000);return `${String(Math.floor(ms/3600000)).padStart(2,'0')}:${String(Math.floor(ms/60000)%60).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')},${String(ms%1000).padStart(3,'0')}`};
let index=0;const srt=board.scenes.flatMap((s:any)=>s.cues.map((c:any)=>`${++index}\n${stamp(s.startFrame+c.startFrame)} --> ${stamp(s.startFrame+c.startFrame+c.durationFrames)}\n${c.text}\n`)).join('\n');
await writeFile(join(root,'output/ai-coding.srt'),srt);
if(Bun.argv.includes('--render')){
 const child=Bun.spawn(['bun',join(root,'scripts/render.ts')],{cwd:repo,stdout:'inherit',stderr:'inherit'});
 process.exit(await child.exited);
}
console.log(`Prepared ${index} Subtitle cues, ${Object.keys(mapping).length} recordings. Native Subtitle durations + after/with dependencies control alignment.`);
