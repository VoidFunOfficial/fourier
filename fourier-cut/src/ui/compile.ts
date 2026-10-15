import { buildUI } from "./build.ts";
const result = await buildUI(process.argv[2]!);
if (!result.success) {
  console.error(result.logs.join("\n"));
  process.exit(1);
}
console.log(JSON.stringify(result.outputs.map((output) => output.path)));
