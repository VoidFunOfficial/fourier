import { defineReact, useFourierContext, useFourierLifecycle, useFourierTimeline, useRef } from "@fourier-video/sdk";

export default defineReact({
  name: "FastRenderPanel",
  schema: {},
  component() {
    const { width, height } = useFourierContext();
    const timeline = useFourierTimeline();
    const root = useRef<HTMLDivElement>(null);
    useFourierLifecycle({
      fourierStart() {
        for (const [index, element] of Array.from(root.current!.children).entries()) {
          timeline.animate(element, [
            { transform: "translate(0px, 0px) rotate(0deg)", opacity: 0.25 },
            { transform: `translate(${width * 0.12}px, ${height * 0.08}px) rotate(${index % 2 ? 75 : -75}deg)`, opacity: 1 },
          ], { easing: "linear", fill: "both" });
        }
      },
      fourierEnd() {},
    });
    return <div ref={root} style={{ width, height, position: "relative", overflow: "hidden" }}>
      {Array.from({ length: 24 }, (_, i) => <div key={i} style={{
        position: "absolute", left: (i % 6) * width / 7, top: Math.floor(i / 6) * height / 5,
        width: width / 8, height: height / 6, borderRadius: 24,
        background: `linear-gradient(125deg, hsl(${i * 15} 80% 60% / 0.8), hsl(${i * 15 + 60} 80% 40% / 0.2))`,
        border: "2px solid #ffffff88", boxShadow: "0 8px 24px #00000044",
      }} />)}
    </div>;
  },
  designPreview: () => ({ props: {}, composition: { width: 1920, height: 1080, durationSeconds: 6 } }),
});
