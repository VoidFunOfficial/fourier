import { defineFourierShader, defineShader, field } from "@fourier-video/sdk";
const shader = defineFourierShader({
  name: "FourierCutAdjustments",
  uniforms: {
    uBrightness: "float",
    uContrast: "float",
    uSaturation: "float",
    uSepia: "float",
    uVignette: "float",
    uBlur: "float",
    uPixelate: "float",
  },
  fragmentShader: `
in vec2 vUv; out vec4 fragColor;
uniform float uBrightness,uContrast,uSaturation,uSepia,uVignette,uBlur,uPixelate;
void main(){
 vec2 uv=vUv;
 if(uPixelate>0.0){float cells=max(4.0,256.0/uPixelate);uv=(floor(uv*cells)+.5)/cells;}
 vec4 source=texture(uFourierSource,uv);
 if(uBlur>0.0){vec2 texel=1.0/vec2(textureSize(uFourierSource,0));source=vec4(0.0);for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++)source+=texture(uFourierSource,uv+vec2(float(x),float(y))*texel*uBlur);source/=25.0;}
 vec3 rgb=(source.rgb-.5)*uContrast+.5+uBrightness;
 float luma=dot(rgb,vec3(.2126,.7152,.0722));rgb=mix(vec3(luma),rgb,uSaturation);
 vec3 sepia=vec3(dot(rgb,vec3(.393,.769,.189)),dot(rgb,vec3(.349,.686,.168)),dot(rgb,vec3(.272,.534,.131)));
 rgb=mix(rgb,sepia,uSepia);rgb*=1.0-uVignette*smoothstep(.2,.7,length(vUv-.5));
 fragColor=vec4(clamp(rgb,0.0,1.0),source.a);
}`,
});
export default defineShader({
  name: "FourierCutAdjustments",
  shader,
  schema: {
    brightness: field.number({
      label: "Brightness",
      default: 0,
      min: -1,
      max: 1,
    }),
    contrast: field.number({ label: "Contrast", default: 1, min: 0, max: 3 }),
    saturation: field.number({
      label: "Saturation",
      default: 1,
      min: 0,
      max: 3,
    }),
    sepia: field.number({ label: "Sepia", default: 0, min: 0, max: 1 }),
    vignette: field.number({ label: "Vignette", default: 0, min: 0, max: 1 }),
    blur: field.number({ label: "Blur", default: 0, min: 0, max: 10 }),
    pixelate: field.number({ label: "Pixelate", default: 0, min: 0, max: 32 }),
  },
  uniforms: ({ props }) => ({
    uBrightness: props.brightness,
    uContrast: props.contrast,
    uSaturation: props.saturation,
    uSepia: props.sepia,
    uVignette: props.vignette,
    uBlur: props.blur,
    uPixelate: props.pixelate,
  }),
  designPreview: () => ({
    props: {},
    subject:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3Crect width='64' height='64' fill='%2300ff00'/%3E%3C/svg%3E",
    composition: { width: 64, height: 64, durationSeconds: 1 },
  }),
});
