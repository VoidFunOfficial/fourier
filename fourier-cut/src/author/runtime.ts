// Bundled into the project on save. Only SDK author APIs; no Cut server dependency.
import * as SDK from "@fourier-video/sdk/project";
import { createElement, type ReactElement } from "@fourier-video/sdk/react";
import type { AuthorElementWireV1 } from "@fourier-video/core/artifact";
import { applyAuthorPatches, type AuthorPatch } from "./patches.ts";

const components = {
  project: SDK.Project,
  canvas: SDK.Canvas,
  timeline: SDK.Timeline,
  group: SDK.Group,
  image: SDK.Image,
  video: SDK.Video,
  audio: SDK.Audio,
  text: SDK.Text,
  subtitle: SDK.Subtitle,
  react: SDK.ReactLayer,
  scene: SDK.Scene,
  template: SDK.Template,
  motion: SDK.Motion,
  shader: SDK.Shader,
  transform: SDK.Transform,
};

function declaration(node: AuthorElementWireV1): ReactElement {
  const component = components[node.tag as keyof typeof components];
  if (!component) throw new Error(`Fourier Cut: 未知节点 ${node.tag}`);
  // All properties are revalidated by the existing Project compiler.
  return createElement(
    component as (props: object) => ReactElement | null,
    node.props,
    ...node.children.map(declaration),
  );
}

export function applyFourierCutEdits(
  input: SDK.AnyProjectDefinition,
  patches: readonly AuthorPatch[],
): SDK.AnyProjectDefinition {
  const definition = SDK.readProjectDefinition(input);
  if (!definition)
    throw new Error("Fourier Cut: default export 不是 Fourier 工程");
  if (definition.kind === "project")
    return SDK.defineProject(
      declaration(
        applyAuthorPatches(SDK.serializeProjectDefinition(definition), patches)
          .root,
      ),
    );
  return SDK.defineTemplate({
    schema: definition.schema,
    render: (props) =>
      declaration(
        applyAuthorPatches(
          SDK.serializeProjectDefinition(
            definition,
            SDK.bindTemplateProps(definition, props).props,
          ),
          patches,
        ).root,
      ),
  });
}
