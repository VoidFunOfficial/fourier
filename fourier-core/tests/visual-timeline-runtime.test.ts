import { describe, expect, test } from "bun:test";
import {
  defaultDomPageCount,
  effectiveDomPageCount,
} from "../src/visual-timeline-runtime.ts";

describe("DOM page concurrency", () => {
  const gib = 1024 * 1024 * 1024;

  test("默认按核心数与内存上限扩展页面上限至 8，仅 FOURIER_LINUX_SINGLE_PROCESS=1 时限制 Linux 单页面", () => {
    const prevLinux = process.env.FOURIER_LINUX_SINGLE_PROCESS;
    const prevPages = Bun.env.FOURIER_DOM_PAGES;
    try {
      delete process.env.FOURIER_LINUX_SINGLE_PROCESS;
      delete Bun.env.FOURIER_DOM_PAGES;
      expect(defaultDomPageCount("linux", 32, 64 * gib)).toBe(8);
      expect(effectiveDomPageCount(8, "linux")).toBe(8);
      process.env.FOURIER_LINUX_SINGLE_PROCESS = "1";
      expect(defaultDomPageCount("linux", 32, 64 * gib)).toBe(1);
      expect(effectiveDomPageCount(8, "linux")).toBe(1);
      expect(effectiveDomPageCount(8, "linux", true)).toBe(8);
    } finally {
      if (prevLinux === undefined)
        delete process.env.FOURIER_LINUX_SINGLE_PROCESS;
      else process.env.FOURIER_LINUX_SINGLE_PROCESS = prevLinux;
      if (prevPages === undefined) delete Bun.env.FOURIER_DOM_PAGES;
      else Bun.env.FOURIER_DOM_PAGES = prevPages;
    }
  });

  test("非 Linux 本地桌面按核心数与系统内存自动限制驻留页面上限", () => {
    const previous = Bun.env.FOURIER_DOM_PAGES;
    try {
      delete Bun.env.FOURIER_DOM_PAGES;
      expect(defaultDomPageCount("darwin", 18, 64 * gib)).toBe(8);
      expect(defaultDomPageCount("darwin", 8, 16 * gib)).toBe(4);
      expect(defaultDomPageCount("darwin", 8, 8 * gib)).toBe(2);
      expect(defaultDomPageCount("darwin", 1, 16 * gib)).toBe(2);
    } finally {
      if (previous === undefined) delete Bun.env.FOURIER_DOM_PAGES;
      else Bun.env.FOURIER_DOM_PAGES = previous;
    }
  });
});
