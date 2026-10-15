import { expect, test } from "bun:test";
import { resizePlacement, rotationDelta } from "../src/ui/canvas-geometry.ts";
test("rotated canvas resize keeps the opposite corner fixed", () => {
  const p = resizePlacement({
    width: 100,
    height: 50,
    rotation: 90,
    scaleX: 2,
    scaleY: 1,
    corner: "se",
    dx: -20,
    dy: 40,
    centered: false,
    aspect: false,
  });
  expect(p.width).toBeCloseTo(120);
  expect(p.height).toBeCloseTo(70);
  expect(p.x).toBeCloseTo(-10);
  expect(p.y).toBeCloseTo(20);
  const centered = resizePlacement({
    width: 100,
    height: 50,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    corner: "nw",
    dx: -10,
    dy: -3,
    centered: true,
    aspect: true,
  });
  expect(centered).toEqual({ width: 120, height: 60, x: 0, y: 0 });
});
test("rotation crosses the angle boundary smoothly and snaps by 15 degrees", () => {
  expect(
    rotationDelta((179 * Math.PI) / 180, (-179 * Math.PI) / 180, false),
  ).toBeCloseTo(2);
  expect(rotationDelta(0, (22 * Math.PI) / 180, true)).toBe(15);
});
