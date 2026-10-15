#!/usr/bin/env bun
import { dirname, resolve } from "node:path";
import { startCutServer } from "./server.ts";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
if (args.includes("--help")) {
  console.log(
    "Fourier Cut\n  bun run cut [--project /path/to/main.tsx] [--root /workspace] [--port 4317] [--host 127.0.0.1]\n  --host 0.0.0.0 可从同一网络的平板/手机连接，使用包含 token 的链接。",
  );
} else {
  const project = value("--project");
  const root =
    value("--root") ??
    (project
      ? dirname(
          resolve(project.endsWith(".tsx") ? project : `${project}/main.tsx`),
        )
      : resolve(import.meta.dir, "../../.."));
  const app = await startCutServer({
    root,
    ...(project ? { project: resolve(project) } : {}),
    ...(value("--port") ? { port: Number(value("--port")) } : {}),
    ...(value("--host") ? { hostname: value("--host")! } : {}),
  });
  console.log(`\nFourier Cut\n${app.url}\n工程目录: ${root}\n`);
  const close = async () => {
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
