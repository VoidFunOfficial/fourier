/** Native Fourier preview: use the compiled project snapshot, no alternative renderer. */
import {readFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import type {ResolvedProject} from '../../../fourier-render-engine/src/types';
const root=resolve(import.meta.dir,'..');
const board=JSON.parse(await readFile(join(root,'storyboard.json'),'utf8'));
const arg=Bun.argv.indexOf('--shot');
if(arg>=0){
 const index=Number(Bun.argv[arg+1]);const shot=board.scenes[index];
 const fraction=Number(Bun.argv[Bun.argv.indexOf('--fraction')+1])||.68;
 const frame=shot.startFrame+Math.min(shot.durationFrames-1,Math.round(shot.durationFrames*fraction));
 const project=JSON.parse(await readFile(join(root,'.render-cache/resolved-project.json'),'utf8')) as ResolvedProject;
 const {renderProjectPreview}=await import('../../../fourier-render-engine/src/preview');
 await mkdir(join(root,'output/qa-v2'),{recursive:true});
 await renderProjectPreview(join(root,'main.tsx'),{output:join(root,'output/qa-v2',`${shot.id}-${fraction}.png`),anchor:`${frame}f`,rangeStart:`${frame}f`,rangeEnd:`${frame+1}f`,overwrite:true},project);
 console.log('Preview',shot.id,fraction);process.exit(0);
}
if(Bun.argv.includes('--motion')){
 for(const [i,fractions] of [[21,[.2,.43]],[25,[.68,.96]],[29,[.5,.86]],[45,[.12,.68]],[48,[.68,.9]]] as const){for(const f of fractions){const child=Bun.spawn(['bun',import.meta.path,'--shot',String(i),'--fraction',String(f)],{stdout:'inherit',stderr:'inherit'});if(await child.exited)process.exit(1);}}process.exit(0);
}
const choices=Bun.argv.includes('--all')?board.scenes.map((_:unknown,i:number)=>i):[2,5,11,14,20,25,29,35,43,45,48];
for(const i of choices){const child=Bun.spawn(['bun',import.meta.path,'--shot',String(i),'--fraction','.68'],{stdout:'inherit',stderr:'inherit'});if(await child.exited)process.exit(1);}
