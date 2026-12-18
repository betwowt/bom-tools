#!/usr/bin/env node
/**
 * Agent control CLI for the desktop prototype (external agents: omp+ds etc.).
 * All calls are unauthenticated loopback requests → actor "agent".
 * Human-only operations (decision / verify) are intentionally rejected by the API.
 *
 * Usage: node tools/agent-ctl.mjs <command> [args] [--flags]
 * Env:   LCSC_DESKTOP_URL (default: discover packaged app port file, else http://127.0.0.1:5180)
 *        LCSC_AGENT_NAME  (default omp+ds)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

function resolveBase() {
  const configured = process.env.LCSC_DESKTOP_URL;
  if (configured) return configured.replace(/\/$/, "");
  try {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const dataDir = process.env.LCSC_APP_DATA || path.join(base, "LCSC-ReviewDesk");
    const port = Number(fs.readFileSync(path.join(dataDir, "port.txt"), "utf8").trim());
    if (Number.isInteger(port) && port > 0 && port < 65536) return `http://127.0.0.1:${port}`;
  } catch {
    // no running packaged app; fall through to the dev server default
  }
  return "http://127.0.0.1:5180";
}

const BASE = resolveBase();
const AGENT_NAME = process.env.LCSC_AGENT_NAME || "omp+ds";

const DECISION_LABEL = {
  undecided: "未决定",
  suggested: "待决策",
  adopted_verified: "采用·已验证",
  adopted_pending: "采用·待验证",
  keep: "保留原件",
  hold: "暂留备样",
  ignored: "忽略",
};

const BOOLEAN_FLAGS = new Set(["json", "help"]);

function printHelp() {
  console.log(`Agent 控制 CLI · 找料评审台原型（${BASE}）

读：
  summary [--json]                     评审摘要（项目/计数/需关注项）
  state                                完整状态 JSON（items / library / ui / activity）
  activity [--json]                    Agent / 人工操作日志
  watch                               SSE 订阅，实时打印状态摘要（人改决策后可看到）

操作（actor=agent，无需人工 token）：
  ui [--view review|versions|change|common|chat|settings] [--select <itemId|none>] [--board-qty N]
  import <file|->                      导入结果 JSON：CLI find 的 result.json（自动识别），
                                       或评审结果 { items?: ReviewItem[], library?: CommonPart[] }
  upsert <file|->                      新增或更新单个物料组 JSON（ReviewItem）
  add-candidate <itemId> <file|-> [--select]   给物料组加/改候选（Candidate JSON）
  select-candidate <itemId> <candidateId>      切换主候选
  add-common <file|->                  新增或更新常用料（CommonPart JSON）
  remove-common <id>                   移除常用料
  reset                                重置为种子快照（原型开发用）

人工边界（会返回 403，用于验证权限）：
  decision <itemId> <undecided|suggested|adopted_verified|adopted_pending|keep|hold|ignored>
                                      Agent 不能设置人工决策；请在界面点选
（验证清单 /api/verify 同样只接受界面请求）

示例：
  node tools/agent-ctl.mjs summary
  node tools/agent-ctl.mjs add-candidate u3 candidate-sgm62118.json --select
  node tools/agent-ctl.mjs import result-revd.json
  node tools/agent-ctl.mjs ui --view review --select u3 --board-qty 200
`);
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      pos.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key) || (key === "select" && (i + 1 >= argv.length || argv[i + 1].startsWith("--")))) {
      flags[key] = true;
    } else {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`--${key} 需要一个值`);
      flags[key] = next;
      i += 1;
    }
  }
  return { pos, flags };
}

async function request(method, urlPath, body, extraHeaders = {}) {
  const headers = { "X-Actor": "agent", "X-Agent-Name": AGENT_NAME, ...extraHeaders };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const error = new Error(String(data?.error || `HTTP ${res.status}`));
    error.status = res.status;
    error.data = data;
    throw error;
  }
  return data;
}

function readJsonInput(arg) {
  const text =
    arg === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(process.cwd(), arg), "utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${arg} 不是合法 JSON：${err.message}`);
  }
}

function printActivity(activity) {
  if (!activity.length) {
    console.log("（暂无操作记录）");
    return;
  }
  for (const entry of activity) {
    const time = new Date(entry.at).toLocaleTimeString("zh-CN", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    console.log(`${time} [${entry.actorName}] ${entry.summary}`);
  }
}

function printSummary(data) {
  const { project, counts, ui, items } = data;
  console.log(`${project.name} · ${project.version} · 板数 ${ui.boardQty} · 视图 ${ui.view}${ui.selectedId ? ` · 选中 ${ui.selectedId}` : ""}`);
  console.log(`关键料 ${counts.items} · 已采纳 ${counts.adopted} · 待复审 ${counts.needsReview} · 常用料 ${counts.library}`);
  const focus = items.filter(
    (i) =>
      i.needsReview ||
      i.decision === "suggested" ||
      i.decision === "undecided" ||
      i.decision === "adopted_pending",
  );
  if (focus.length) {
    console.log("需关注：");
    for (const item of focus) {
      const cand = item.candidate ? ` ← ${item.candidate.brand} ${item.candidate.mpn}` : "";
      const flags = `${item.needsReview ? " · 待复审" : ""}${item.candidateCount > 1 ? ` · 候选 ${item.candidateCount}` : ""}`;
      console.log(`- ${item.refs} ${item.fnLabel}：${DECISION_LABEL[item.decision] ?? item.decision}${flags}${cand}`);
    }
  }
}

function printStateBrief(state) {
  const needsReview = state.items.filter((i) => i.needsReview).length;
  const adopted = state.items.filter(
    (i) => i.decision === "adopted_verified" || i.decision === "adopted_pending",
  ).length;
  const last = state.activity[0];
  console.log(
    `[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] 视图 ${state.view} · 选中 ${state.selectedId ?? "-"} · 板数 ${state.boardQty} · 已采纳 ${adopted} · 待复审 ${needsReview}${last ? ` · 最近：${last.summary}` : ""}`,
  );
}

async function watch() {
  const res = await fetch(`${BASE}/api/events`, { headers: { Accept: "text/event-stream" } });
  if (!res.ok || !res.body) throw new Error(`SSE 连接失败（HTTP ${res.status}）`);
  console.log("已连接 /api/events，按 Ctrl+C 退出…");
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          const state = JSON.parse(line.slice(5).trim());
          if (state && Array.isArray(state.items)) printStateBrief(state);
        } catch {
          // ignore non-state events
        }
      }
    }
  }
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const command = pos[0];
  if (!command || command === "help" || flags.help) {
    printHelp();
    return;
  }

  switch (command) {
    case "summary": {
      const data = await request("GET", "/api/summary");
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else printSummary(data);
      return;
    }
    case "state": {
      const data = await request("GET", "/api/state");
      console.log(JSON.stringify(data.state, null, 2));
      return;
    }
    case "activity": {
      const data = await request("GET", "/api/activity");
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else printActivity(data.activity ?? []);
      return;
    }
    case "ui": {
      const patch = {};
      if (flags.view !== undefined) patch.view = flags.view;
      if (flags.select !== undefined) patch.selectedId = flags.select === "none" ? null : flags.select;
      if (flags["board-qty"] !== undefined) patch.boardQty = Number(flags["board-qty"]);
      if (Object.keys(patch).length === 0) throw new Error("ui 需要 --view / --select / --board-qty 至少一个");
      const data = await request("POST", "/api/ui", patch);
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(`OK · view=${data.state.view} · selectedId=${data.state.selectedId ?? "-"} · boardQty=${data.state.boardQty}`);
      return;
    }
    case "import": {
      if (!pos[1]) throw new Error("import 需要 JSON 文件路径（或 - 从 stdin 读取）");
      const raw = readJsonInput(pos[1]);
      const body = Array.isArray(raw) ? { items: raw } : raw;
      const data = await request("POST", "/api/import/result", body);
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else {
        console.log(data.summary);
        const s = data.stats;
        console.log(
          `新增 ${s.added} · 更新 ${s.updated} · 待复审 ${s.needsReview} · 忽略 Agent 决策 ${s.ignoredDecisions} · 常用料 +${s.libAdded}/更新 ${s.libUpdated}`,
        );
      }
      return;
    }
    case "upsert": {
      if (!pos[1]) throw new Error("upsert 需要 ReviewItem JSON 文件路径（或 -）");
      const item = readJsonInput(pos[1]);
      const data = await request("POST", "/api/items", { item });
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(data.summary);
      return;
    }
    case "add-candidate": {
      if (!pos[1] || !pos[2]) throw new Error("add-candidate 需要 <itemId> <Candidate JSON 文件|->");
      const candidate = readJsonInput(pos[2]);
      const data = await request(
        "POST",
        `/api/items/${encodeURIComponent(pos[1])}/candidates`,
        { candidate, select: flags.select === true },
      );
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(data.summary);
      return;
    }
    case "select-candidate": {
      if (!pos[1] || !pos[2]) throw new Error("select-candidate 需要 <itemId> <candidateId>");
      const data = await request(
        "POST",
        `/api/items/${encodeURIComponent(pos[1])}/select-candidate`,
        { candidateId: pos[2] },
      );
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(data.summary);
      return;
    }
    case "add-common": {
      if (!pos[1]) throw new Error("add-common 需要 CommonPart JSON 文件路径（或 -）");
      const part = readJsonInput(pos[1]);
      const data = await request("POST", "/api/library", { part });
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(`常用料已保存：${data.part.brand} ${data.part.mpn}（${data.part.lcsc}）`);
      return;
    }
    case "remove-common": {
      if (!pos[1]) throw new Error("remove-common 需要 <id>");
      const data = await request("DELETE", `/api/library/${encodeURIComponent(pos[1])}`);
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(`已移除常用料 ${pos[1]}`);
      return;
    }
    case "decision": {
      if (!pos[1] || !pos[2]) throw new Error("decision 需要 <itemId> <decision>");
      const data = await request(
        "POST",
        `/api/items/${encodeURIComponent(pos[1])}/decision`,
        { decision: pos[2] },
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    case "reset": {
      const data = await request("POST", "/api/reset", {});
      if (flags.json) console.log(JSON.stringify(data, null, 2));
      else console.log(`已重置：${data.state.items.length} 组关键料，${data.state.library.length} 项常用料`);
      return;
    }
    case "watch": {
      await watch();
      return;
    }
    default:
      throw new Error(`未知命令 ${command}（用 --help 查看用法）`);
  }
}

main().catch((err) => {
  const status = err.status ? ` (HTTP ${err.status})` : "";
  console.error(`错误${status}：${err.message}`);
  process.exit(1);
});
