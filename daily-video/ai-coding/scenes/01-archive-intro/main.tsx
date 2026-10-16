import { Canvas,defineProject,Project,Timeline,ReactLayer,Subtitle,Video,Audio,Image } from '@fourier-video/sdk/project';
import scene from './timing.json';
export default defineProject(<Project id="s01-archive-intro" version="1.0" audioSampleRate={48000}>
 <Canvas width={1920} height={1080} fps={30} background="#f4f0e7" colorSpace="sRGB"/>
 <Timeline>
 <ReactLayer id="visual" at="0f" duration={`${scene.durationFrames}f`} component="Visual.tsx" props={{beats:JSON.stringify(scene.beats),seconds:scene.durationFrames/30}} x={960} y={540} width={1920} height={1080} layer={0}/>
<Video id="archive-footage" at="0f" duration={`${scene.durationFrames}f`} src="assets/video/water-experiment.mp4" sourceIn="0s" fit="cover" audio={false} loop x={954} y={347} width={650} height={450} layer={2}/>
 {scene.cues.flatMap((cue,i)=>[<Subtitle key={cue.id} id={cue.id} {...(i===0?{at:'0f'}:{after:scene.cues[i-1]!.id})} duration={`${cue.durationFrames}f`} record={true} {...('recordSrc' in cue?{recordSrc:cue.recordSrc as string}:{})} content={cue.text} font="assets/fonts/heiti-subset.ttf" fontSize={40} lineHeight={1.3} color="#f9f7f1" align="center" verticalAlign="center" x={960} y={988} width="auto" height={78} maxLines={2} layer={20}/>,<Image key={`plate-${cue.id}`} id={`plate-${cue.id}`} with={cue.id} duration={`${cue.durationFrames}f`} src="assets/images/subtitle-plate.svg" fit="stretch" x={960} y={988} width={cue.plateWidth} height={88} layer={19}/>])}
 </Timeline>
</Project>);
