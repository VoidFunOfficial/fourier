import { AsyncLocalStorage } from "node:async_hooks";
import { RenderCapacity } from "@fourier-video/core/timeline";
import { emitDiagnostic, type DiagnosticTarget } from "./render-diagnostics.ts";
import { fail } from "./errors.ts";

interface RenderExecution {
  capacity: RenderCapacity;
  active: number;
  peak: number;
}
const execution = new AsyncLocalStorage<RenderExecution>();

/** A nested Scene/Template shares its export's encoder budget. */
export async function withRenderConcurrency<T>(workers: number, action: () => Promise<T>, diagnostics: DiagnosticTarget = {}): Promise<T> {
  if (workers <= 1 || execution.getStore() !== undefined) return action();
  const state: RenderExecution = { capacity: new RenderCapacity(workers), active: 0, peak: 0 };
  try { return await execution.run(state, action); }
  finally {
    state.capacity.close();
    emitDiagnostic(diagnostics, { phase: "cleanup", scope: "render/parallel", status: "info",
      message: "共享编码工作池已结束", details: { workers, peakEncoders: state.peak, activeEncoders: state.active } });
  }
}

export async function acquireEncoder(signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) fail("RENDER_CANCELLED", "等待编码任务时已取消");
  const state = execution.getStore();
  if (state === undefined) return () => {};
  const lease = await state.capacity.acquire(1, signal);
  if (signal?.aborted) { lease.release(); fail("RENDER_CANCELLED", "等待编码任务时已取消"); }
  state.peak = Math.max(state.peak, ++state.active);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state.active--;
    lease.release();
  };
}

export async function withEncoder<T>(signal: AbortSignal | undefined, action: () => Promise<T>): Promise<T> {
  const release = await acquireEncoder(signal);
  try { return await action(); } finally { release(); }
}
