export type Corner = "nw" | "ne" | "sw" | "se";
/** Convert screen-aligned canvas deltas into the rotated element's local axes. */
export function resizePlacement(input: {
  width: number;
  height: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  corner: Corner;
  dx: number;
  dy: number;
  centered: boolean;
  aspect: boolean;
}) {
  const r = (input.rotation * Math.PI) / 180,
    c = Math.cos(r),
    s = Math.sin(r);
  const xSign = input.corner.endsWith("e") ? 1 : -1;
  const ySign = input.corner.startsWith("s") ? 1 : -1;
  const sx = Math.max(0.0001, Math.abs(input.scaleX)),
    sy = Math.max(0.0001, Math.abs(input.scaleY));
  const factor = input.centered ? 2 : 1;
  let width = Math.max(
    1,
    input.width + (xSign * (input.dx * c + input.dy * s) * factor) / sx,
  );
  let height = Math.max(
    1,
    input.height + (ySign * (-input.dx * s + input.dy * c) * factor) / sy,
  );
  if (input.aspect) {
    const ratio =
      Math.abs(width / input.width - 1) > Math.abs(height / input.height - 1)
        ? width / input.width
        : height / input.height;
    width = Math.max(1, input.width * ratio);
    height = Math.max(1, input.height * ratio);
  }
  const localX = input.centered ? 0 : (xSign * (width - input.width) * sx) / 2;
  const localY = input.centered
    ? 0
    : (ySign * (height - input.height) * sy) / 2;
  return {
    width,
    height,
    x: localX * c - localY * s,
    y: localX * s + localY * c,
  };
}
export function rotationDelta(start: number, end: number, snap: boolean) {
  const degrees =
    (Math.atan2(Math.sin(end - start), Math.cos(end - start)) * 180) / Math.PI;
  return snap ? Math.round(degrees / 15) * 15 : degrees;
}
