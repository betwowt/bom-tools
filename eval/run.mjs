#!/usr/bin/env node
/**
 * Evaluation launcher: bundles eval/harness.ts with esbuild and runs it.
 * Usage: node eval/run.mjs [harness args...]
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const esbuildPath = path.join(root, "apps", "desktop", "node_modules", "esbuild", "lib", "main.js");
const { build } = await import(pathToFileURL(esbuildPath).href);

const outDir = path.join(root, ".tmp-eval");
fs.mkdirSync(outDir, { recursive: true });
const entry = process.argv.includes("--paired") ? "paired" : "harness";
const outFile = path.join(outDir, entry + ".mjs");
await build({
  entryPoints: [path.join(root, "eval", entry + ".ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: outFile,
  packages: "external",
  logLevel: "warning",
  sourcemap: false,
});
const res = spawnSync(process.execPath, [outFile, ...process.argv.slice(2)], {
  stdio: "inherit",
  cwd: root,
});
process.exit(res.status ?? 1);
