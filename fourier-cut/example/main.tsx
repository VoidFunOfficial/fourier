import { Canvas, defineProject, Group, Image, Project, Timeline, Transform } from "@fourier-video/sdk/project";

// This source remains readable and executable after editing in Fourier Cut.
const SHOTS = [
  { id: "the-idea", image: "01-idea.svg", duration: "3s" },
  { id: "in-motion", image: "02-motion.svg", duration: "4s" },
  { id: "your-story", image: "03-story.svg", duration: "3s" },
];
export default defineProject(
  <Project id="A little room for imagination" version="1.0" audioSampleRate={48000}>
    <Canvas width={1280} height={720} fps={30} background="#141a15" colorSpace="sRGB" />
    <Timeline>
      <Group id="story" mode="sequence" at="0f">
        {SHOTS.map((shot) => <Image key={shot.id} id={shot.id} duration={shot.duration}
          src={`assets/${shot.image}`} fit="cover" x={640} y={360} width={1280} height={720} layer={0}>
          <Transform id={`${shot.id}-reveal`} at="0f" duration="12f" fill="forwards" easing="ease-out"
            keyframes={[
              { offset: 0, translateX: 0, translateY: 10, scaleX: 1.03, scaleY: 1.03, rotation: 0, opacity: 0 },
              { offset: 1, translateX: 0, translateY: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1 },
            ]} />
        </Image>)}
      </Group>
      <Image id="fourier-mark" with="story" offset="12f" duration="9s18f" src="assets/mark.svg"
        fit="contain" x={1110} y={625} width={180} height={48} layer={2} />
      <Image id="end-note" after="story" offset="-30f" duration="30f" src="assets/end-note.svg"
        fit="contain" x={640} y={630} width={340} height={50} layer={3} />
    </Timeline>
  </Project>,
);
