import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BoundedWorkerRunner } from "../src/bounded-worker-runner.ts";
import { CoreError } from "../src/errors.ts";
import { SecureExecutionHost } from "../src/secure-execution-host.ts";

let previousMode: string | undefined;
beforeEach(() => {
  previousMode = process.env.FOURIER_SECURE_EXECUTION;
  process.env.FOURIER_SECURE_EXECUTION = "0";
});
afterEach(() => {
  if (previousMode === undefined) delete process.env.FOURIER_SECURE_EXECUTION;
  else process.env.FOURIER_SECURE_EXECUTION = previousMode;
});

function execute(javascript: string, signal?: AbortSignal) {
  return new SecureExecutionHost().execute({
    profile: "artifact-inspect",
    workerJavascript: javascript,
    input: { answer: 42 },
    ...(signal === undefined ? {} : { signal }),
  });
}

describe("execution mode", () => {
  test.each([undefined, "", "0", "false", "off", " FALSE ", "typo"])(
    "%p uses local workers with input and host APIs",
    async (mode) => {
      if (mode === undefined) delete process.env.FOURIER_SECURE_EXECUTION;
      else process.env.FOURIER_SECURE_EXECUTION = mode;
      expect(
        await execute(`globalThis.onmessage = ({ data }) => globalThis.postMessage(JSON.stringify({
      revision: 1, profile: "artifact-inspect", ok: true,
      value: { ...JSON.parse(data), process: typeof process, fetch: typeof fetch, self: self === globalThis },
    }));`),
      ).toEqual({
        answer: 42,
        process: "object",
        fetch: "function",
        self: true,
      });
    },
  );

  test.each(["1", "true", "on", " TRUE "])(
    "%p enables secure execution when requested",
    async (mode) => {
      process.env.FOURIER_SECURE_EXECUTION = mode;
      const runner = spyOn(
        BoundedWorkerRunner.prototype,
        "run",
      ).mockResolvedValue("secure");
      try {
        expect(await execute("throw new Error('must not run locally');")).toBe(
          "secure",
        );
        expect(runner).toHaveBeenCalledTimes(1);
      } finally {
        runner.mockRestore();
      }
    },
  );

  test("secure failures never silently fall back to local execution", async () => {
    process.env.FOURIER_SECURE_EXECUTION = "1";
    const error = new CoreError("SECURE_EXECUTION_LIMIT", "queue full");
    const runner = spyOn(
      BoundedWorkerRunner.prototype,
      "run",
    ).mockRejectedValue(error);
    try {
      await expect(
        execute("throw new Error('must not run locally');"),
      ).rejects.toBe(error);
    } finally {
      runner.mockRestore();
    }
  });

  test("24 simultaneous local evaluations bypass the secure queue", async () => {
    const values = await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        execute(`globalThis.onmessage = () => {
        setInterval(() => {}, 1000);
        setTimeout(() => globalThis.postMessage(JSON.stringify({
          revision: 1, profile: "artifact-inspect", ok: true, value: ${index},
        })), 25);
      };`),
      ),
    );
    expect(values).toEqual(Array.from({ length: 24 }, (_, index) => index));
  });

  test("protocol checks and author error codes remain intact", async () => {
    for (const response of [
      '"not-json"',
      "{}",
      'JSON.stringify({ revision: 1, profile: "wrong", ok: true, value: 1 })',
    ]) {
      await expect(
        execute(
          `globalThis.onmessage = () => globalThis.postMessage(${response});`,
        ),
      ).rejects.toMatchObject({ code: "SECURE_EXECUTION_PROTOCOL_INVALID" });
    }
    await expect(
      execute(`globalThis.onmessage = () => globalThis.postMessage(JSON.stringify({
      revision: 1, profile: "artifact-inspect", ok: false,
      error: { code: "AUTHOR_ERROR", message: "invalid props", details: { field: "title" } },
    }));`),
    ).rejects.toMatchObject({
      code: "AUTHOR_ERROR",
      message: "invalid props",
      details: { field: "title" },
    });
  });

  test("worker exceptions and premature exits reject instead of hanging", async () => {
    await expect(
      execute('throw new Error("broken bundle");'),
    ).rejects.toMatchObject({
      code: "ARTIFACT_EXECUTION_FAILED",
      message: "broken bundle",
    });
    await expect(execute("process.exit(7);")).rejects.toMatchObject({
      code: "ARTIFACT_EXECUTION_FAILED",
      details: { exitCode: 7 },
    });
  });

  test("cancellation terminates a synchronously stuck local worker", async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 50);
    try {
      await expect(
        execute("while (true) {}", controller.signal),
      ).rejects.toMatchObject({
        code: "ARTIFACT_EXECUTION_FAILED",
        message: "执行已取消",
      });
      await expect(
        execute("while (true) {}", controller.signal),
      ).rejects.toMatchObject({
        code: "ARTIFACT_EXECUTION_FAILED",
        message: "执行已取消",
      });
    } finally {
      clearTimeout(timeout);
    }
  });
});
