/** Batch the native CLI, giving each preview a fresh Chromium lifecycle. */
import {resolve,join} from 'node:path';
import {readFile,mkdir} from 'node:fs/promises';
const root=resolve(import.meta.dir,'..'),repo=resolve(root,'../..');
const board=JSON.parse(await readFile(join(root,'storyboard.json'),'utf8'));
await mkdir(join(root,'output/qa'),{recursive:true});
const chosen=Bun.argv.includes('--all')?board.scenes.map((_:any,i:number)=>i):[0,3,5,7,11,14,20,21,24,26,29,34,38,41,45,48];
for(const i of chosen){
 const s=board.scenes[i],f=s.startFrame+Math.round(s.durationFrames*.62);
 const args=['bun',join(repo,'fourier-render-engine/src/cli.ts'),'preview',join(root,'main.tsx'),'--output',join(root,'output/qa',s.id+'.png'),'--anchor',`${f}f`,'--range-start',`${f}f`,'--range-end',`${f+1}f`,'--overwrite','--ai'];
 const child=Bun.spawn(args,{cwd:repo,stdout:'pipe',stderr:'pipe'});
 const [stdout,stderr,status]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
 if(status){console.error(stdout,stderr);process.exit(status);}
 console.log('Preview',s.id);
}
