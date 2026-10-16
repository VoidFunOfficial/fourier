import {Canvas,defineProject,Project,Timeline,Scene} from '@fourier-video/sdk/project';
import sequences from './sequences.json';
export default defineProject(<Project id="ai-coding-lesson-one" version="1.0" audioSampleRate={48000}>
<Canvas width={1920} height={1080} fps={30} background="#f4f0e7" colorSpace="sRGB"/>
<Timeline>{sequences.map((s,i)=><Scene preview key={s.id} id={s.id} src={s.src} {...(i===0?{at:'0f'}:{after:sequences[i-1]!.id})}/>)}</Timeline></Project>);
