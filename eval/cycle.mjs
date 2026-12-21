#!/usr/bin/env node
// One immutable evaluation bundle per revision. No git checkout, browser or
// model calls. Only the explicit "collect" command fetches public projects.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { build } from "../apps/desktop/node_modules/esbuild/lib/main.js";
import { assertDisjoint, assess, triage } from "./cycle-report.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const root = "eval/results/cycles";
const usage = [
  "node eval/cycle.mjs start ROUND [--data DIR,DIR --limit 50 --extra 9]",
  "node eval/cycle.mjs check ROUND TRIAL",
  "node eval/cycle.mjs collect BATCH [--count 40] [--dry-run]",
  "node eval/cycle.mjs verify ROUND TRIAL RUN --data DIR[,DIR] [--limit 20]",
  "node eval/cycle.mjs replay ROUND TRIAL RUN --replay DIR",
].join("\n");
const [action, ...args] = process.argv.slice(2);
const options = {start:["data","limit","extra"], check:[], collect:["count","dry-run"], verify:["data","limit"], replay:["replay"]};
if (!Object.hasOwn(options, action)) {
  console.log(usage);
  process.exit(!action || action === "--help" ? 0 : 1);
}
const { values, positionals } = parseArgs({args, allowPositionals:true,
  options:Object.fromEntries(options[action].map(k => [k, {type:k === "dry-run" ? "boolean" : "string"}]))});
assert.equal(positionals.length, {start:1,check:2,collect:1,verify:3,replay:3}[action], usage);
for (const name of positionals) {
  assert.ok(/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name) && !/^(base|con|prn|aux|nul|com\d|lpt\d)$/.test(name), "请使用小写英文、数字、下划线或短横线命名，避开保留名 " + name);
}
const [id, trial, run] = positionals;
const round = root + "/" + id;
const base = round + "/base";
const candidate = round + "/" + trial;
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) => fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2), {flag:"wx"});
const hash = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const mkdir = dir => {
  fs.mkdirSync(path.dirname(dir), {recursive:true});
  assert.ok(!fs.existsSync(dir), "不会覆盖已有结果，请更换名称 " + dir);
  fs.mkdirSync(dir);
};
function number(key, fallback) {
  const n = Number(values[key] ?? fallback);
  assert.ok(Number.isSafeInteger(n) && n >= (key === "extra" ? 0 : 1), "参数无效 --" + key);
  return n;
}
function invoke(...argv) {
  const result = spawnSync(process.execPath, argv, {stdio:"inherit", windowsHide:true,
    env:{...process.env, LCSC_REPO_DIR:process.cwd()}});
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error("子任务未完成，请检查上方日志 " + argv[0]);
}

function collect() {
  const dir = "eval/data/" + id;
  assert.ok(!fs.existsSync(dir), "新批次不能复用已有目录 " + dir);
  const seen = new Set();
  fs.mkdirSync("eval/data", {recursive:true});
  for (const folder of fs.readdirSync("eval/data", {withFileTypes:true})) {
    const index = "eval/data/" + folder.name + "/index.json";
    if (!folder.isDirectory() || !fs.existsSync(index)) continue;
    for (const p of read(index)) {
      assert.match(p.uuid, /^[a-f0-9]{32}$/i);
      seen.add(p.uuid.toLowerCase());
    }
  }
  const count = number("count", 40);
  console.log("历史去重 " + seen.size + " 个项目，计划下载 " + count + " 个至 " + dir);
  if (values["dry-run"]) return;
  mkdir(dir);
  const skip = dir + "/skip.json";
  write(skip, [...seen].map(uuid => ({uuid})));
  invoke("tools/oshwhub-download.mjs", "--count", String(count), "--single-board", "--max-rows", "100",
    "--out", dir, "--skip-index", skip);
  console.log("下一步执行 node tools/oshwhub-eda-export.mjs --data " + dir);
}

function protocol() {
  const files = ["eval/cycle.mjs","eval/cycle-report.mjs","eval/paired.ts","eval/replay.ts",
    "eval/ground-truth.ts","eval/compare.mjs","package-lock.json","apps/desktop/package-lock.json"];
  return {node:process.version, pdfjs:read("node_modules/pdfjs-dist/package.json").version,
    hashes:Object.fromEntries(files.map(file => [file, hash(file)]))};
}
async function freeze(dir, sets) {
  const outfile = dir + "/paired.mjs";
  const bundle = await build({entryPoints:["eval/paired.ts"], outfile, bundle:true, platform:"node",
    format:"esm", packages:"external", metafile:true});
  // Capture the actual working copies of the evaluated modules, including untracked changes.
  for (const file of Object.keys(bundle.metafile.inputs)) {
    if (!file.startsWith("apps/desktop/control/")) continue;
    const target = dir + "/source/" + file;
    fs.mkdirSync(path.dirname(target), {recursive:true});
    fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
  }
  const manifest = {created:new Date().toISOString(), sets, protocol:protocol(), bundle:hash(outfile)};
  write(dir + "/snapshot.json", manifest);
}
function frozen(dir) {
  const info = read(dir + "/snapshot.json");
  assert.deepEqual(info.protocol, protocol(), "评测程序、依赖锁或运行环境已改变，需重新建立基线");
  assert.equal(info.bundle, hash(dir + "/paired.mjs"), "评测快照已改变");
  return info;
}
function evaluate(dir, set, target, recording) {
  const output = target + ".json";
  invoke(dir + "/paired.mjs", "--audit", "--data", set.data, "--offset", String(set.offset),
    "--limit", String(set.limit), "--out", output, ...(recording ? ["--replay", recording] : []));
  const data = read(output);
  assert.ok(data.cacheFiles > 0, "需要非空的本地商城缓存");
  const errors = data.failures.filter(f => !Object.hasOwn(f, "ref"));
  assert.ok(!errors.length, "导入抛错，需先复查 " + JSON.stringify(errors.slice(0, 3)));
  write(target + "-triage.md", triage(data, read(output + ".audit.json")));
  return data;
}
function compare(first, second, target) {
  const a = first + ".json", b = second + ".json";
  invoke("eval/compare.mjs", a, b, target + "-compare.md");
  const {markdown, changes, ...summary} = assess(read(a), read(b), read(a + ".audit.json"), read(b + ".audit.json"));
  write(target + "-changes.json", changes);
  write(target + "-decision.md", markdown);
  console.log(summary.status, target + "-decision.md");
  if (summary.status === "BLOCK") process.exitCode = 2;
  return summary;
}

function identities(reports) {
  const seen = [];
  const dirs = new Set();
  for (const {projects} of reports) {
    assertDisjoint(seen, projects);
    for (const {uuid, dir, pdfHash, bomHash} of projects) {
      assert.ok(!dirs.has(dir), "项目目录名重复 " + dir);
      dirs.add(dir);
      seen.push({uuid, dir, pdfHash, bomHash});
    }
  }
  return seen;
}
async function fixed() {
  const starting = action === "start";
  let sets;
  if (starting) {
    const data = values.data ?? "eval/data/validation,eval/data/validation2";
    const limit = number("limit", 50), extra = number("extra", 9);
    sets = [{name:"main", data, limit, offset:0}];
    if (extra) sets.push({name:"extra", data, limit:extra, offset:limit});
    mkdir(round);
  } else {
    sets = frozen(base).sets;
    assert.ok(fs.existsSync(base + "/complete.json"), "基线未完成");
  }
  const dir = starting ? base : candidate;
  mkdir(dir);
  await freeze(dir, sets);
  const reports = sets.map(s => evaluate(dir, s, dir + "/" + s.name));
  assert.ok(reports.every(r => r.cacheHash === reports[0].cacheHash), "组间缓存有变化，请重跑");
  const projects = identities(reports);
  const scores = {};
  if (!starting) for (const {name} of sets) scores[name] = compare(base + "/" + name, dir + "/" + name, dir + "/" + name);
  write(dir + "/complete.json", {projects, scores, cacheHash:reports[0].cacheHash});
  console.log("结果目录 " + dir);
}

function validate() {
  const main = frozen(base).sets[0];
  frozen(candidate);
  const baseline = read(base + "/complete.json");
  read(candidate + "/complete.json");
  const fresh = action === "verify";
  assert.ok(fresh ? values.data : values.replay, usage);
  const set = fresh ? {data:values.data, limit:number("limit", 20), offset:0} : main;
  const dir = candidate + "/" + action + "-" + run;
  mkdir(dir);
  const original = evaluate(base, set, dir + "/before", values.replay);
  const projects = identities([original]);
  assert.equal(original.cacheHash, baseline.cacheHash, "缓存已改变，请重新建立基线");
  if (fresh) {
    // Batches made by collect retain the UUID list at download time.
    const firstBatch = set.data.split(",")[0];
    if (fs.existsSync(firstBatch + "/skip.json")) {
      const skipped = new Set(read(firstBatch + "/skip.json").map(p => p.uuid));
      for (const project of projects) assert.ok(!skipped.has(project.uuid), "历史项目 " + project.dir);
    }
    // Remember consumed boards even if the candidate subsequently fails.
    for (const name of fs.readdirSync(root, {recursive:true})) {
      if (path.basename(name) === "complete.json" || path.basename(name) === "used.json") {
        assertDisjoint(read(path.join(root, name)).projects, projects);
      }
    }
    write(dir + "/used.json", {projects});
  } else {
    const fixed = read(base + "/main.json");
    assert.deepEqual(projects, identities([fixed]), "回放与固定主测的输入不一致");
  }
  evaluate(candidate, set, dir + "/after", values.replay);
  const scores = compare(dir + "/before", dir + "/after", dir + "/result");
  write(dir + "/complete.json", {projects, scores, set, replay:values.replay});
  console.log("结果目录 " + dir);
}

if (action === "collect") collect();
else if (action === "start" || action === "check") await fixed();
else validate();
