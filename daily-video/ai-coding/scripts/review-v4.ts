/** Native Fourier preview: use the compiled project snapshot, no alternative renderer. */
import {readFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import type {ResolvedProject} from '../../../fourier-render-engine/src/types';
const root=resolve(import.meta.dir,'..');
const board=JSON.parse(await readFile(join(root,'storyboard.json'),'utf8'));
const arg=Bun.argv.indexOf('--shot');
if(arg>=0){
 const index=Number(Bun.argv[arg+1]);const shot=board.scenes[index];
 const secondArg=Bun.argv.indexOf('--second');
 const fraction=secondArg>=0?Number(Bun.argv[secondArg+1])*30/shot.durationFrames:Number(Bun.argv[Bun.argv.indexOf('--fraction')+1])||.68;
 const frame=shot.startFrame+Math.min(shot.durationFrames-1,Math.round(shot.durationFrames*fraction));
 const project=JSON.parse(await readFile(join(root,'.render-cache/resolved-project.json'),'utf8')) as ResolvedProject;
 const {renderProjectPreview}=await import('../../../fourier-render-engine/src/preview');
 await mkdir(join(root,'output/qa-v4'),{recursive:true});
 await renderProjectPreview(join(root,'main.tsx'),{output:join(root,'output/qa-v4',`${shot.id}-${fraction}.png`),anchor:`${frame}f`,rangeStart:`${frame}f`,rangeEnd:`${frame+1}f`,overwrite:true},project);
 console.log('Preview',shot.id,fraction);process.exit(0);
}
if(Bun.argv.includes('--beats')){
 const samples=[
  [2,8,.9],[3,15,.9],[7,31,.8],[13,60,.9],[18,92,.8],[33,196,.9],[37,219,.9],[43,260,.9],
  [15,72,1.2],[15,74,.8],[15,77,.8],[20,105,1.5],[21,109,-.2],[21,109,1.2],
  [25,142,.8],[29,174,1.6],[32,194,1.1],[36,217,1.8],[38,228,1.3],[48,297,4.5]
 ];
 for(const [i,p,offset] of samples){const shot=board.scenes[i];const beat=shot.beats.find((b:any)=>b.paragraph===p);if(!beat)throw new Error(`Missing beat ${p}`);const second=Math.min(shot.durationFrames/30-.1,beat.start+offset);const child=Bun.spawn(['bun',import.meta.path,'--shot',String(i),'--second',String(second)],{stdout:'inherit',stderr:'inherit'});if(await child.exited)process.exit(1);}process.exit(0);
}
if(Bun.argv.includes('--motion')){
 for(const [i,fractions] of [[21,[.2,.43]],[25,[.68,.96]],[29,[.5,.86]],[45,[.12,.68]],[48,[.68,.9]]] as const){for(const f of fractions){const child=Bun.spawn(['bun',import.meta.path,'--shot',String(i),'--fraction',String(f)],{stdout:'inherit',stderr:'inherit'});if(await child.exited)process.exit(1);}}process.exit(0);
}
const choices=Bun.argv.includes('--all')?board.scenes.map((_:unknown,i:number)=>i):[0,1,2,3,4,6,7,8,13,18,19,28,29,30,33,37,39,43,46];
for(const i of choices){const child=Bun.spawn(['bun',import.meta.path,'--shot',String(i),'--fraction','.68'],{stdout:'inherit',stderr:'inherit'});if(await child.exited)process.exit(1);}
