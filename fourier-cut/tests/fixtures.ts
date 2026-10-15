import type {
  AuthorElementWireV1,
  ProjectDefinitionSnapshotV1,
} from "@fourier-video/core/artifact";
import { compileProjectDeclaration } from "@fourier-video/render-engine";
export const wire = (
  tag: string,
  props: Record<string, unknown>,
  children: AuthorElementWireV1[] = [],
): AuthorElementWireV1 => ({ revision: 1, tag, props, children });
export const image = (
  id: string,
  props: Record<string, unknown> = {},
  children: AuthorElementWireV1[] = [],
) =>
  wire(
    "image",
    {
      id,
      duration: "30f",
      src: "image.png",
      fit: "contain",
      x: 32,
      y: 24,
      width: 64,
      height: 48,
      layer: 0,
      ...props,
    },
    children,
  );
export const transform = (id: string, props: Record<string, unknown> = {}) =>
  wire("transform", {
    id,
    at: "0f",
    duration: "10f",
    fill: "forwards",
    easing: "linear",
    keyframes: [
      {
        offset: 0,
        translateX: 0,
        translateY: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        opacity: 0,
      },
      {
        offset: 1,
        translateX: 0,
        translateY: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        opacity: 1,
      },
    ],
    ...props,
  });
export const definition = (
  nodes: AuthorElementWireV1[],
  fps = 30,
): ProjectDefinitionSnapshotV1 => ({
  revision: 1,
  kind: "project",
  parameters: {},
  bindings: {},
  bindingSources: {},
  root: wire(
    "project",
    { id: "test", version: "1.0", audioSampleRate: 48000 },
    [
      wire("canvas", {
        width: 64,
        height: 48,
        fps,
        background: "#000000",
        colorSpace: "sRGB",
      }),
      wire("timeline", {}, nodes),
    ],
  ),
});
export const compile = (value: ProjectDefinitionSnapshotV1) =>
  compileProjectDeclaration(value, {
    projectDir: "/tmp/fourier-cut-fixture",
    validateAssets: false,
  });
export const fixtureSource = `import { Canvas, defineProject, Group, Image, Project, Timeline } from "@fourier-video/sdk/project";
// Keep the calculation, loop, and this comment intact.
const LENGTH = 10 * 3;
const shots = ["a", "b"];
export default defineProject(<Project id="computed" version="1.0" audioSampleRate={48000}>
<Canvas width={64} height={48} fps={30} background="#000000" colorSpace="sRGB"/>
<Timeline><Group id="group" mode="sequence" at="1s">
{shots.map(id => <Image key={id} id={id} duration={LENGTH + "f"} src="image.png" fit="contain" x={32} y={24} width={64} height={48} layer={0}/>)}</Group>
<Image id="tail" after="group" offset="-2f" duration="4f" src="image.png" fit="contain" x={32} y={24} width={64} height={48} layer={1}/>
</Timeline></Project>);`;
