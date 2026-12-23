#!/usr/bin/env node

// Rejects newly added files above the size limit. Large assets that are
// already tracked are left alone; only additions are checked.
//
//   node scripts/check-large-files.mjs              # staged files (pre-commit)
//   node scripts/check-large-files.mjs --base <ref> # files added in <ref>...HEAD (CI)
//
// LARGE_FILE_LIMIT_MB overrides the 5 MiB limit; ALLOW_LARGE_FILES=1 skips the check.

import { execFileSync } from "node:child_process";

const limitMb = Number(process.env.LARGE_FILE_LIMIT_MB ?? 5);
if (!Number.isFinite(limitMb) || limitMb <= 0) {
  console.error(
    `LARGE_FILE_LIMIT_MB must be a positive number, got ${process.env.LARGE_FILE_LIMIT_MB}`,
  );
  process.exit(2);
}
if (process.env.ALLOW_LARGE_FILES === "1") process.exit(0);

const args = process.argv.slice(2);
const baseIndex = args.indexOf("--base");
const base = baseIndex === -1 ? undefined : args[baseIndex + 1];
if (baseIndex !== -1 && !base) {
  console.error("Usage: check-large-files.mjs [--base <ref>]");
  process.exit(2);
}

const git = (...gitArgs) =>
  execFileSync("git", gitArgs, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const listed = base
  ? git("diff", "--name-only", "-z", "--diff-filter=AC", `${base}...HEAD`)
  : git("diff", "--cached", "--name-only", "-z", "--diff-filter=AC");
const files = listed.split("\0").filter(Boolean);
const objectPrefix = base ? "HEAD:" : ":";
const limitBytes = limitMb * 1024 * 1024;

const oversized = files
  .map((path) => ({
    path,
    bytes: Number(git("cat-file", "-s", `${objectPrefix}${path}`).trim()),
  }))
  .filter(({ bytes }) => bytes > limitBytes);

if (oversized.length > 0) {
  console.error(`Files larger than ${limitMb} MiB must not be added:`);
  for (const { path, bytes } of oversized) {
    console.error(`  ${path} (${(bytes / 1024 / 1024).toFixed(1)} MiB)`);
  }
  console.error(
    "Keep large media outside Git, or set ALLOW_LARGE_FILES=1 for an approved exception.",
  );
  process.exit(1);
}
