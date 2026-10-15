import { demoEntry, demoHelp, parseDemoArgs } from "./demos.ts";

export async function main(args: readonly string[] = Bun.argv.slice(2)): Promise<void> {
  const options = parseDemoArgs("preview", args);
  if (options.help) { console.log(demoHelp("preview")); return; }
  const { startPreviewServer } = await import("../../fourier-sdk/src/preview.ts");
  const server = await startPreviewServer({ entryPath: demoEntry(options.demo), hostname: "127.0.0.1", port: 0, watch: true });
  console.log(`voidavatar ${options.demo} preview: ${server.url}`);
  const stop = async () => { await server.stop(); process.exit(0); };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  await new Promise<never>(() => {});
}
if (import.meta.main) await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
});
