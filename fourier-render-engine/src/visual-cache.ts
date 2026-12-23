import { ContentIndex } from "./content-index.ts";

const VISUAL_CACHE_SCHEMA = "fourier-visual-source-v3";

export class VisualContentDigester extends ContentIndex {
  readonly #dependencies = new Map<string, Promise<string[]>>();

  dependencies(
    key: string,
    collect: () => Promise<string[]>,
  ): Promise<string[]> {
    let pending = this.#dependencies.get(key);
    if (pending === undefined) {
      pending = collect().catch((error) => {
        this.#dependencies.delete(key);
        throw error;
      });
      this.#dependencies.set(key, pending);
    }
    return pending;
  }

  override digest(
    input: unknown,
    files: readonly string[] = [],
  ): Promise<string> {
    return super.digest({ schema: VISUAL_CACHE_SCHEMA, input }, files);
  }
}
