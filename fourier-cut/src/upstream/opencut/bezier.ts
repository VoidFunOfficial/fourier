export type NormalizedCubicBezier = [number, number, number, number];

/** OpenCut's scalar Bezier presentation helper; timing is evaluated by Fourier. */
export function getBezierPoint({ progress, p0, p1, p2, p3 }: {
  progress: number; p0: number; p1: number; p2: number; p3: number;
}): number {
  const t = progress;
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}
