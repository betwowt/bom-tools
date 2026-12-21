#!/usr/bin/env node
/**
 * Export schematic PDF + 立创EDA 专业版 BOM TSV for downloaded OSHWHub projects.
 *
 * Drives the installed 嘉立创EDA专业版 desktop CLI (`lceda-pro`, v4.1.70+) in a hidden
 * headless editor session: openProject(uuid) -> export current schematic PDF + BOM.
 * Public OSHWHub projects open without login; no user project is modified.
 *
 * Usage:
 *   node tools/oshwhub-eda-export.mjs --data eval/data/oshwhub [--limit N] [--only <dir>]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function arg(name, fallback) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (!next || next.startsWith("--")) return true;
  return next;
}

const dataDir = path.resolve(String(arg("data", "eval/data/oshwhub")));
const limit = Number(arg("limit", "999"));
const only = arg("only", "");
const bin = String(arg("bin", process.env.LCEDA_PRO_BIN || "lceda-pro"));
const tmpDir = path.join(dataDir, ".tmp-export");
fs.mkdirSync(tmpDir, { recursive: true });

function runCli(args, timeoutMs = 120000) {
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  const raw = (res.stdout || "").trim();
  const start = raw.indexOf("{");
  if (start < 0) throw new Error(`lceda-pro ${args[0]} returned no JSON: ${(res.stderr || "").slice(0, 300)}`);
  const text = raw.slice(start);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // CLI can print progress lines before JSON; try line starts from the end.
    const lines = text.split(/\r?\n/).filter((line) => line.trimStart().startsWith("{"));
    let ok = null;
    for (const line of lines) {
      try {
        ok = JSON.parse(line);
      } catch {
        /* keep last valid */
      }
    }
    if (!ok) throw new Error(`cannot parse lceda-pro output: ${text.slice(0, 300)}`);
    parsed = ok;
  }
  return parsed;
}

const EXPORT_CODE = `
const uuid = __CLI__.args.uuid;
const out = {};
try {
  await eda.dmt_Project.openProject(uuid);
  const info = await eda.dmt_Project.getCurrentProjectInfo();
  out.projectName = info.friendlyName || info.name || "";
  const boards = Array.isArray(info.data) ? info.data : [];
  out.boards = boards.length;
  const pageUuids = [];
  for (const board of boards) {
    const schematics = Array.isArray(board?.schematic) ? board.schematic : board?.schematic ? [board.schematic] : [];
    for (const sch of schematics) {
      for (const page of sch.page || []) pageUuids.push(page.uuid);
    }
  }
  out.pages = pageUuids.length;
  if (pageUuids.length) {
    await eda.dmt_EditorControl.openDocument(pageUuids[0]);
    await new Promise((r) => setTimeout(r, 1500));
  }
  const pdf = await eda.sch_ManufactureData.getExportDocumentFile(
    info.friendlyName || "schematic",
    "PDF",
    { theme: "Black on White" },
    "Current Schematic",
  );
  if (pdf) {
    const buf = new Uint8Array(await pdf.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    }
    out.pdf = { name: pdf.name || "schematic.pdf", size: buf.length, base64: btoa(bin) };
  }
  const bom = await eda.sch_ManufactureData.getBomFile("BOM", "csv");
  if (bom) {
    out.bomName = bom.name || "BOM.csv";
    out.bomText = await bom.text();
  }
} catch (error) {
  out.err = String(error && error.stack ? error.stack : error);
}
return out;
`;

function ensureSession() {
  // Never switch projects in another CLI user's editor.
  const opened = runCli(["open", "--headless", "true"], 60000);
  if (!opened?.ok) throw new Error(`cannot start headless lceda-pro: ${JSON.stringify(opened).slice(0, 300)}`);
  return { sessionId: opened.value.sessionId };
}

const index = JSON.parse(fs.readFileSync(path.join(dataDir, "index.json"), "utf8"));
const targets = index
  .filter((entry) => (only ? entry.dir === only : true))
  .slice(0, limit)
  .map((entry) => {
    if (!/^[a-f0-9]{32}$/i.test(entry.uuid) || !/^[\w\u4e00-\u9fff-]+$/.test(entry.dir)) {
      throw new Error("Invalid project identifier in index.json");
    }
    return { ...entry, targetDir: path.join(dataDir, entry.dir) };
  });

const session = ensureSession();
console.log(`EDA headless session: ${session.sessionId}`);
const codeFile = path.join(tmpDir, "export-code.js");
fs.writeFileSync(codeFile, EXPORT_CODE);

let done = 0;
let failed = 0;
try {
  for (const entry of targets) {
    const pdfPath = path.join(entry.targetDir, "schematic.pdf");
    const bomPath = path.join(entry.targetDir, "bom-eda.tsv");
    if (fs.existsSync(pdfPath) && fs.existsSync(bomPath) && fs.statSync(pdfPath).size > 1000 &&
        fs.existsSync(path.join(entry.targetDir, "eda-meta.json")) && fs.readFileSync(bomPath, "utf8").trim().includes("\n")) {
      console.log(`skip ${entry.dir} (already exported)`);
      continue;
    }
    let res;
    try {
      res = runCli([
        "invoke", "--session", session.sessionId, "--code-file", codeFile,
        "--args", JSON.stringify({ uuid: entry.uuid }), "--timeout", "120000",
      ], 180000);
    } catch (error) {
      res = { ok: false, error };
    }
    const value = res?.value;
    if (!res?.ok || value?.err || !value?.pdf?.base64 || !value?.bomText?.trim().includes("\n")) {
      failed += 1;
      const message = value?.err || res?.error?.message || "missing PDF or BOM";
      fs.writeFileSync(path.join(entry.targetDir, "eda-error.txt"), String(message));
      console.log(`FAIL ${entry.dir}: ${String(message).split("\n")[0].slice(0, 160)}`);
      continue;
    }
    const pdfBuf = Buffer.from(value.pdf.base64, "base64");
    fs.writeFileSync(pdfPath, pdfBuf);
    fs.writeFileSync(bomPath, value.bomText);
    const exportMeta = {
      projectName: value.projectName,
      boards: value.boards,
      pages: value.pages,
      pdfName: value.pdf.name,
      pdfBytes: pdfBuf.length,
      bomBytes: Buffer.byteLength(value.bomText),
      exportedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(entry.targetDir, "eda-meta.json"), JSON.stringify(exportMeta, null, 2));
    done += 1;
    console.log(
      `[${done + failed}/${targets.length}] ${entry.dir}: pdf=${(pdfBuf.length / 1024).toFixed(0)}KB pages=${value.pages} bom=${exportMeta.bomBytes}B`,
    );
  }
} finally {
  runCli(["session", "close", "--session", session.sessionId, "--destroy"], 20000);
}
console.log(`done: exported ${done}, failed ${failed}`);
if (failed > 0) process.exitCode = 1;
