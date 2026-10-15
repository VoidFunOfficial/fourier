import { join } from "node:path";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

/** Same Tailwind 4 stylesheet and theme as the vendored OpenCut UI. */
export async function buildUI(outdir: string, minify = false) {
  return Bun.build({
    entrypoints: [
      join(import.meta.dir, "app.tsx"),
      join(
        import.meta.dir,
        "../upstream/opencut/transcription/transcription-worker.ts",
      ),
    ],
    naming: "[name].[ext]",
    root: join(import.meta.dir, ".."),
    target: "browser",
    outdir,
    minify,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "opencut-tailwind",
        setup(build) {
          // Native interpolation is browser-safe; its error class comes from
          // the pure Core module, without loading Core's server compiler entry.
          build.onResolve({ filter: /^@fourier-video\/core$/ }, (args) =>
            args.importer.endsWith("/fourier-render-engine/src/errors.ts")
              ? {
                  path: join(
                    import.meta.dir,
                    "../../../fourier-core/src/errors.ts",
                  ),
                }
              : undefined,
          );

          build.onLoad({ filter: /app\.css$/ }, async ({ path }) => {
            const result = await postcss([
              tailwind({ optimize: minify }),
            ]).process(await Bun.file(path).text(), { from: path });
            return {
              contents: result.css,
              loader: "css",
              resolveDir: import.meta.dir,
            };
          });
        },
      },
    ],
  });
}
