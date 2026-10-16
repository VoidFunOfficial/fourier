/** Compile and render in separate native Fourier processes on macOS. */
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import type {ResolvedProject} from '../../../fourier-render-engine/src/types.ts';
const root=resolve(import.meta.dir,'..'),entry=join(root,'main.tsx');
const snapshot=join(root,'.render-cache','resolved-project.json');
if(Bun.argv.includes('--compile')){
 const {loadProject}=await import('../../../fourier-render-engine/src/project-compiler.ts');
 const project=await loadProject(entry);
 await mkdir(join(root,'.render-cache'),{recursive:true});
 await writeFile(snapshot,JSON.stringify(project));
 process.exit(0);
}
if(Bun.argv.includes('--snapshot')){
 const {renderProject}=await import('../../../fourier-render-engine/src/renderer.ts');
 const project=JSON.parse(await readFile(snapshot,'utf8')) as ResolvedProject;
 const result=await renderProject(entry,{output:join(root,'output/ai-coding-v5-nailong-1080p.mp4'),overwrite:true,fastRender:false,preset:'fast',crf:19,domPages:8,frameConcurrency:8,onDiagnostic:event=>console.log(JSON.stringify(event)),onProgress:event=>console.log(JSON.stringify(event))},project);
 console.log(JSON.stringify(result));process.exit(0);
}
for(const phase of ['--compile','--snapshot']){
 const child=Bun.spawn(['bun',import.meta.path,phase],{stdout:'inherit',stderr:'inherit'});
 const status=await child.exited;if(status)process.exit(status);
}
