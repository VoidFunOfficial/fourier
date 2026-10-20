import { describe, expect, test } from "bun:test";
import {
  defaultDomPageCount,
  effectiveDomPageCount,
} from "../src/visual-timeline-runtime.ts";

describe("DOM page concurrency", () => {
  test("Linux 默认保留单页面，显式并行导出使用请求的页面数量", () => {
    expect(defaultDomPageCount("linux", 32)).toBe(1);
    expect(effectiveDomPageCount(8, "linux")).toBe(1);
    expect(effectiveDomPageCount(8, "linux", true)).toBe(8);
  });
});
