#!/usr/bin/env node
/**
 * Download public hardware projects from 立创开源硬件平台 (oshwhub.com).
 *
 * - Metadata:   GET /api/project/{uuid}
 * - BOM rows:   GET /api/project/{uuid}/proImages (board.schematic.boms / pcb_info.boms)
 * - Attachments: optional PDF/zip files from project metadata.
 *
 * Output layout (one directory per project):
 *   <out>/<uuid-short>-<slug>/meta.json
 *   <out>/<uuid-short>-<slug>/bom.json      raw BOM rows
 *   <out>/<uuid-short>-<slug>/bom.csv       立创EDA 专业版风格 TSV (No., Quantity, Comment, ...)
 *   <out>/<uuid-short>-<slug>/index.json    one entry per saved project
 *
 * Usage:
 *   node tools/oshwhub-download.mjs --count 50 --out eval/data/oshwhub \
 *     [--origin pro] [--min-rows 8] [--max-rows 150] [--attachments]
 */
import fs from "node:fs";
import path from "node:path";

const API = "https://oshwhub.com/api";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function arg(name, fallback) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  if (!next || next.startsWith("--")) return true;
  return next;
}

const count = Number(arg("count", "50"));
const outDir = path.resolve(String(arg("out", "eval/data/oshwhub")));
const origin = String(arg("origin", "pro"));
const minRows = Number(arg("min-rows", "8"));
const maxRows = Number(arg("max-rows", "150"));
const withAttachments = arg("attachments", false) === true;
const singleBoard = arg("single-board", false) === true;
const skipIndexPath = arg("skip-index", "");
const delayMs = Number(arg("delay", "250"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, { retries = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json", Referer: "https://oshwhub.com/" },
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 80)}`);
      }
      if (!res.ok || data?.success === false) {
        throw new Error(data?.code ? `API ${data.code}` : `HTTP ${res.status}`);
      }
      return data;
    } catch (error) {
      lastError = error;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError;
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

/** The proImages BOM field is sometimes double-encoded: string -> { uuid, boms: string } -> rows[]. */
function extractBomRows(proImages) {
  const boards = proImages?.result?.boards ?? [];
  for (const board of boards) {
    for (const holder of [board?.schematic?.boms, board?.pcb_info?.boms]) {
      let parsed = parseMaybeJson(holder);
      if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
        parsed = parseMaybeJson(parsed.boms);
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  }
  return [];
}

function tsvCell(value) {
  return String(value ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

function bomToTsv(rows) {
  const header = [
    "No.",
    "Quantity",
    "Comment",
    "Designator",
    "Footprint",
    "Value",
    "Manufacturer Part",
    "Manufacturer",
    "Supplier Part",
    "Supplier",
  ];
  const lines = [header.join("\t")];
  rows.forEach((row, index) => {
    const name = tsvCell(row.Name ?? row.Comment ?? row.Value);
    lines.push(
      [
        index + 1,
        row.Quantity ?? "",
        name,
        row.Designator ?? "",
        row.Footprint ?? "",
        name,
        row["Manufacturer Part"] ?? row.MPN ?? "",
        row.Manufacturer ?? "",
        row["Supplier Part"] ?? row.LCSC ?? "",
        row.Supplier ?? "",
      ]
        .map(tsvCell)
        .join("\t"),
    );
  });
  return `${lines.join("\n")}\n`;
}

function shortSlug(pathStr) {
  const name = String(pathStr || "").split("/").filter(Boolean).pop() || "project";
  return (
    name
      .replace(/[^A-Za-z0-9\u4e00-\u9fff]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "project"
  );
}

async function downloadAttachment(meta, destDir) {
  if (!Array.isArray(meta.attachments)) return [];
  fs.mkdirSync(destDir, { recursive: true });
  const saved = [];
  for (const att of meta.attachments) {
    const fileName = String(att?.name || "").replace(/[\\/:*?"<>|]+/g, "_");
    if (!fileName || !/\.(pdf|zip|csv|xlsx?)$/i.test(fileName)) continue;
    const src = String(att?.src || "");
    if (!src) continue;
    const url = src.startsWith("http") ? src : `https://image.lceda.cn${src}`;
    try {
      const target = new URL(url);
      if (target.protocol !== "https:" || !/(^|\.)(?:lceda\.cn|oshwhub\.com)$/i.test(target.hostname)) continue;
      const res = await fetch(url, { redirect: "error", headers: { "User-Agent": UA, Referer: "https://oshwhub.com/" } });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(path.join(destDir, fileName), buf);
      saved.push({ name: fileName, bytes: buf.length });
    } catch {
      /* attachment download is best-effort */
    }
  }
  return saved;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const index = [];
  const seenUuids = new Set();
  if (skipIndexPath) {
    const skip = JSON.parse(fs.readFileSync(path.resolve(String(skipIndexPath)), "utf8"));
    for (const entry of skip) {
      if (!/^[a-f0-9]{32}$/i.test(entry?.uuid)) throw Error("Invalid UUID in --skip-index");
      seenUuids.add(entry.uuid.toLowerCase());
    }
  }
  const maxPages = Math.ceil((count * 4) / 50) + 20;
  let page = 1;

  while (index.length < count && page <= maxPages) {
    const url = `${API}/project?page=${page}&pageSize=50&type=1&origin=${encodeURIComponent(origin)}&public=1`;
    process.stdout.write(`list page ${page} ... `);
    let list;
    try {
      list = await getJson(url);
    } catch (error) {
      console.log(`failed: ${error.message}`);
      break;
    }
    const items = list?.result?.lists ?? [];
    console.log(`${items.length} projects`);

    for (const item of items) {
      if (index.length >= count) break;
      if (!/^[a-f0-9]{32}$/i.test(item?.uuid) || seenUuids.has(item.uuid.toLowerCase())) continue;
      seenUuids.add(item.uuid.toLowerCase());
      let images;
      try {
        images = await getJson(`${API}/project/${item.uuid}/proImages`);
      } catch {
        continue;
      }
      const boards = images?.result?.boards ?? [];
      if (singleBoard && boards.length !== 1) continue;
      const rows = extractBomRows(images).filter(
        (row) => row && (row.Name || row.Designator || row["Supplier Part"]),
      );
      if (rows.length < minRows || rows.length > maxRows) continue;
      let meta;
      try {
        meta = (await getJson(`${API}/project/${item.uuid}`))?.result;
      } catch {
        continue;
      }
      if (!meta) continue;
      const dirName = `${item.uuid.slice(0, 8)}-${shortSlug(item.path)}`;
      const destDir = path.join(outDir, dirName);
      fs.mkdirSync(destDir, { recursive: true });
      const record = {
        uuid: item.uuid,
        path: item.path,
        url: `https://oshwhub.com/${item.path}`,
        name: meta.name || item.name,
        origin: meta.origin || origin,
        rowCount: rows.length,
        boards: boards.length,
        sourceRows: meta.attachments?.length ?? 0,
        downloadedAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(destDir, "bom.json"), JSON.stringify(rows, null, 2));
      fs.writeFileSync(path.join(destDir, "bom.csv"), bomToTsv(rows));
      if (withAttachments) {
        record.attachments = await downloadAttachment(meta, path.join(destDir, "attachments"));
      }
      fs.writeFileSync(path.join(destDir, "meta.json"), JSON.stringify(record, null, 2));
      index.push({ ...record, dir: dirName });
      fs.writeFileSync(path.join(outDir, "index.json"), JSON.stringify(index, null, 2));
      console.log(`[${index.length}/${count}] ${record.name} (${rows.length} BOM rows) -> ${dirName}`);
      await sleep(delayMs);
    }
    page += 1;
    await sleep(delayMs);
  }

  fs.writeFileSync(path.join(outDir, "index.json"), JSON.stringify(index, null, 2));
  console.log(`done: ${index.length} projects saved to ${outDir}`);
  if (index.length < count) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
