/**
 * Dependency and LCSC login diagnostics for the review desk.
 *
 * The packaged exe embeds PDF/KiCad/BOM parsing, but live LCSC lookup and auto
 * sourcing reuse the repository CLI + Playwright browser profile. These checks
 * surface missing pieces and let the UI install Node/modules or open a logged-in
 * browser profile without making the user guess.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { isRecord } from "./record";
import {
  appDataDir,
  embeddedCliMode,
  findBrowserExecutable,
  managedNodeDir,
  managedNodeExe,
  resolveNodeBin,
} from "./runtime-env";
import { cliWorkspaceDir, resolveCliInvocation, resolveRepoRoot } from "./lcsc-lookup";

const MIN_NODE_MAJOR = 22;
const EDGE_DOWNLOAD_URL = "https://www.microsoft.com/zh-cn/edge/download";

export type SystemCheckStatus = "ok" | "warn" | "fail";
export type SystemCheckId = "node" | "cli" | "modules" | "browser" | "login";
export type SystemInstallComponent = "node" | "modules" | "browser";

export interface SystemCheckEntry {
  id: SystemCheckId;
  label: string;
  status: SystemCheckStatus;
  requiredForLive: boolean;
  detail: string;
  action?: "install_node" | "install_modules" | "install_browser" | "open_login" | "retry";
  actionLabel?: string;
  path?: string;
}

export interface SystemCheckResult {
  liveReady: boolean;
  summary: string;
  checkedAt: string;
  checks: SystemCheckEntry[];
  cacheCount: number;
  repoRoot: string | null;
  profileDir: string | null;
  loginWindowOpen: boolean;
}

interface NodeInfo {
  found: boolean;
  sufficient: boolean;
  path?: string;
  version?: string;
  source: "env" | "managed" | "system" | "none";
  detail: string;
}

interface LoginCheck {
  loggedIn: boolean;
  checked: boolean;
  detail: string;
  profileDir: string | null;
}

interface CommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

let loginWindowProcess: ChildProcess | null = null;
let loginWindowStarting = false;

function loginWindowIsOpen(): boolean {
  return (
    loginWindowStarting ||
    (!!loginWindowProcess &&
      loginWindowProcess.exitCode === null &&
      !loginWindowProcess.killed)
  );
}

function probeNodeExecutable(executable: string): { version: string; major: number } | null {
  try {
    const result = spawnSync(executable, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return null;
    const version = `${result.stdout || ""}${result.stderr || ""}`.trim().split(/\r?\n/)[0] || "";
    const match = version.match(/v?(\d+)\./);
    return match ? { version, major: Number(match[1]) } : null;
  } catch {
    return null;
  }
}

function findNodeInfo(): NodeInfo {
  const candidates: Array<{ exe: string; source: "env" | "managed" | "system" }> = [];
  const envBin = process.env.LCSC_NODE_BIN?.trim();
  if (envBin) candidates.push({ exe: envBin, source: "env" });
  const managed = managedNodeExe();
  if (fs.existsSync(managed)) candidates.push({ exe: managed, source: "managed" });
  candidates.push({ exe: "node", source: "system" });

  for (const candidate of candidates) {
    const probed = probeNodeExecutable(candidate.exe);
    if (!probed) continue;
    const sufficient = probed.major >= MIN_NODE_MAJOR;
    let resolvedPath = candidate.exe;
    if (candidate.source === "system" && process.platform === "win32") {
      const where = spawnSync("where.exe", ["node"], { encoding: "utf8", windowsHide: true });
      const first = (where.stdout || "").split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (first) resolvedPath = first;
    }
    return {
      found: true,
      sufficient,
      path: resolvedPath,
      version: probed.version,
      source: candidate.source,
      detail: sufficient ? `${probed.version}` : `${probed.version}（需要 ≥ ${MIN_NODE_MAJOR}）`,
    };
  }
  return { found: false, sufficient: false, source: "none", detail: `未检测到 Node.js（需要 ≥ ${MIN_NODE_MAJOR}）` };
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: boolean } = {},
): Promise<CommandResult> {
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  let stdout = "";
  let stderr = "";
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (result: CommandResult): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    resolve(result);
  };
  let child: ChildProcess;
  try {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      shell: options.shell === true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return Promise.resolve({
      ok: false,
      code: null,
      stdout: "",
      stderr: "",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
    finish({
      ok: false,
      code: null,
      stdout,
      stderr,
      error: `命令超时（${Math.round((options.timeoutMs ?? 30000) / 1000)}s）`,
    });
  }, options.timeoutMs ?? 30000);
  timer.unref?.();
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
    if (stdout.length > 256 * 1024) stdout = stdout.slice(-128 * 1024);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > 256 * 1024) stderr = stderr.slice(-128 * 1024);
  });
  child.on("error", (error) => {
    finish({ ok: false, code: null, stdout, stderr, error: error.message });
  });
  child.on("close", (code) => {
    finish({ ok: code === 0, code, stdout, stderr });
  });
  return promise;
}

function parseJsonPayload(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const attempts = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  for (const attempt of attempts) {
    if (!attempt.trim().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(attempt.trim()) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // try next
    }
  }
  const start = trimmed.lastIndexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(start)) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // ignore
    }
  }
  return null;
}

function countCacheFiles(dir: string | null): number {
  if (!dir) return 0;
  const cacheDir = path.join(dir, ".lcsc-cache");
  try {
    return fs.readdirSync(cacheDir).filter((name) => name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

async function checkLogin(
  node: NodeInfo,
  cliOk: boolean,
  modulesOk: boolean,
  browserOk: boolean,
  workspaceDir: string,
  browserPath: string | null,
): Promise<LoginCheck> {
  const profileDir = path.join(workspaceDir, ".lcsc-profile");
  if (loginWindowIsOpen()) {
    return {
      loggedIn: false,
      checked: false,
      detail: "登录窗口已打开；请在窗口中完成立创登录并关闭窗口，然后点「重新检测」",
      profileDir,
    };
  }
  if (!node.sufficient || !cliOk || !modulesOk || !browserOk) {
    return {
      loggedIn: false,
      checked: false,
      detail: "依赖项未就绪，暂时无法检测立创登录",
      profileDir,
    };
  }
  const invocation = resolveCliInvocation(
    ["login-check", "--profile", profileDir, "--json"],
    browserPath && !process.env.LCSC_BROWSER_PATH ? { LCSC_BROWSER_PATH: browserPath } : {},
  );
  if (!invocation) {
    return {
      loggedIn: false,
      checked: false,
      detail: "无法检测登录：查价 CLI 不可用",
      profileDir,
    };
  }
  const result = await runProcess(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env,
    timeoutMs: 25000,
  });
  const payload = parseJsonPayload(result.stdout);
  if (payload && payload.ok !== false) {
    const loggedIn = payload.loggedIn === true;
    return {
      loggedIn,
      checked: true,
      detail:
        loggedIn
          ? "已检测到立创登录态（实时查价与自动找料可直接使用）"
          : typeof payload.detail === "string" && payload.detail
            ? payload.detail
            : "未检测到立创登录态；请打开登录窗口登录一次",
      profileDir: typeof payload.profileDir === "string" ? payload.profileDir : profileDir,
    };
  }
  const rawError =
    (typeof payload?.error === "string" ? payload.error : "") ||
    result.error ||
    result.stderr.trim().split(/\r?\n/)[0] ||
    "未知错误";
  if (/SingletonLock|ProcessSingleton|already in use|user data directory|配置正在使用中|正在使用中/i.test(rawError)) {
    return {
      loggedIn: false,
      checked: false,
      detail: "无法检测登录：查价浏览器配置正在使用中（请关闭已打开的登录/查价窗口后重试）",
      profileDir,
    };
  }
  return {
    loggedIn: false,
    checked: false,
    detail: `无法检测登录：${rawError.slice(0, 160)}`,
    profileDir,
  };
}

export async function checkSystem(): Promise<SystemCheckResult> {
  const embedded = embeddedCliMode();
  const detectedNode = findNodeInfo();
  const node: NodeInfo = embedded
    ? {
        found: true,
        sufficient: true,
        version: `v${process.versions.node}`,
        source: "managed",
        detail: `内置 Node.js v${process.versions.node}（随软件运行，无需外部安装）`,
      }
    : detectedNode;
  const repoRoot = resolveRepoRoot() ?? null;
  const workspaceDir = cliWorkspaceDir();
  const cliOk = embedded || (!!repoRoot && fs.existsSync(path.join(repoRoot, "src", "cli.js")));
  const missingModules: string[] = [];
  if (!embedded && repoRoot && cliOk) {
    for (const name of ["playwright-core", "pdf-parse"]) {
      if (!fs.existsSync(path.join(repoRoot, "node_modules", name, "package.json"))) {
        missingModules.push(name);
      }
    }
  }
  const modulesOk = cliOk && (embedded || missingModules.length === 0);
  const browserPath = findBrowserExecutable();
  const browserOk = !!browserPath;
  const cacheCount = countCacheFiles(workspaceDir);
  const loginWindowOpenAtStart = loginWindowIsOpen();
  const loginRaw = await checkLogin(node, cliOk, modulesOk, browserOk, workspaceDir, browserPath);
  const loginWindowOpen = loginWindowOpenAtStart || loginWindowIsOpen();
  const login: LoginCheck =
    loginWindowOpen && !loginRaw.loggedIn
      ? {
          loggedIn: false,
          checked: false,
          detail: "登录窗口已打开；请在窗口中完成立创登录并关闭窗口，然后点「重新检测」",
          profileDir: loginRaw.profileDir,
        }
      : loginRaw;

  const checks: SystemCheckEntry[] = [
    {
      id: "node",
      label: "Node.js ≥ 22",
      status: node.sufficient ? "ok" : "fail",
      requiredForLive: true,
      detail: node.sufficient
        ? `${node.detail}${node.path ? ` · ${node.path}` : ""}`
        : node.found
          ? `版本过低：${node.detail}`
          : "未检测到 Node.js；实时查价/自动找料需要 Node.js，可点右侧自动安装",
      ...(node.sufficient
        ? {}
        : { action: "install_node" as const, actionLabel: "自动安装 Node" }),
      ...(node.path ? { path: node.path } : {}),
    },
    {
      id: "cli",
      label: "立创查价 CLI 模块",
      status: cliOk ? "ok" : "fail",
      requiredForLive: true,
      detail: cliOk
        ? embedded
          ? "已内置查价 CLI 模块（与软件绑定，无需外部 src/cli.js）"
          : `已找到 src/cli.js · ${repoRoot}`
        : "未找到 src/cli.js；当前安装包只含导入/查看功能，实时查价与自动找料需要包含查价 CLI 的完整版或目录",
      ...(repoRoot && !embedded ? { path: repoRoot } : {}),
    },
    {
      id: "modules",
      label: "CLI 依赖模块",
      status: modulesOk ? "ok" : "fail",
      requiredForLive: true,
      detail: embedded
        ? "playwright-core、pdf-parse 已内置"
        : !cliOk
          ? "缺少查价 CLI 目录，无法检查/安装模块"
          : modulesOk
            ? "playwright-core、pdf-parse 已安装"
            : `缺少 node_modules：${missingModules.join("、")}`,
      ...(cliOk && !modulesOk && !embedded
        ? { action: "install_modules" as const, actionLabel: "安装依赖模块" }
        : {}),
    },
    {
      id: "browser",
      label: "本机 Edge / Chrome",
      status: browserOk ? "ok" : "fail",
      requiredForLive: true,
      detail: browserOk
        ? `已找到浏览器 · ${browserPath}`
        : "未找到 Microsoft Edge 或 Google Chrome；实时立创查询需要本机浏览器",
      ...(browserOk
        ? { path: browserPath ?? undefined }
        : { action: "install_browser" as const, actionLabel: "自动安装 Edge" }),
    },
    {
      id: "login",
      label: "立创商城登录检测",
      status: login.loggedIn ? "ok" : "warn",
      requiredForLive: true,
      detail: login.detail,
      ...(node.sufficient && cliOk && modulesOk && browserOk && !loginWindowOpen
        ? {
            action: "open_login" as const,
            actionLabel: login.loggedIn ? "重新登录" : "打开登录窗口",
          }
        : {}),
      ...(login.profileDir ? { path: login.profileDir } : {}),
    },
  ];

  const coreReady = node.sufficient && cliOk && modulesOk && browserOk;
  const liveReady = coreReady && login.loggedIn;
  const missing: string[] = [];
  if (!node.sufficient) missing.push("Node.js ≥ 22");
  if (!cliOk) missing.push("查价 CLI 模块");
  else if (!modulesOk) missing.push("CLI 依赖模块");
  if (!browserOk) missing.push("Edge / Chrome");
  if (coreReady && !login.loggedIn) missing.push("立创登录");
  const summary = liveReady
    ? "运行环境就绪：可导入、实时查价与自动找料"
    : `导入可用；实时查价/自动找料未就绪：${missing.length > 0 ? missing.join("、") : login.detail}`;

  return {
    liveReady,
    summary,
    checkedAt: new Date().toISOString(),
    checks,
    cacheCount,
    repoRoot,
    profileDir: login.profileDir,
    loginWindowOpen,
  };
}

function firstLine(value: string, max = 240): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

async function downloadBuffer(url: string, timeoutMs = 180000): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}（${url}）`);
  return Buffer.from(await response.arrayBuffer());
}

function findNodeDir(root: string): string | null {
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      const nodeExe = path.join(dir, process.platform === "win32" ? "node.exe" : "bin/node");
      if (fs.existsSync(nodeExe)) return dir;
      const nested = findNodeDir(dir);
      if (nested) return nested;
    }
  } catch {
    // ignore
  }
  return null;
}

let nodeInstallPromise: Promise<string> | null = null;

async function installManagedNode(): Promise<string> {
  if (nodeInstallPromise) return nodeInstallPromise;
  nodeInstallPromise = (async () => {
    if (process.platform !== "win32") {
      throw new Error("自动安装当前只支持 Windows；请手动安装 Node.js ≥ 22");
    }
    const existing = fs.existsSync(managedNodeExe()) ? probeNodeExecutable(managedNodeExe()) : null;
    if (existing && existing.major >= MIN_NODE_MAJOR) {
      return `已存在 Node.js ${existing.version}（${managedNodeDir()}）`;
    }
    let release: { version: string; filename: string; url: string; sha256: string } | null = null;
    let lastIndexError: unknown = null;
    for (const dir of ["latest-v22.x", "latest-v24.x"]) {
      try {
        const indexText = (await downloadBuffer(`https://nodejs.org/dist/${dir}/SHASUMS256.txt`, 30000)).toString("utf8");
        const match = indexText.match(/^([0-9a-f]{64})\s+(node-(v\d+\.\d+\.\d+)-win-x64\.zip)\s*$/m);
        if (match) {
          release = {
            sha256: match[1],
            filename: match[2],
            version: match[3],
            url: `https://nodejs.org/dist/${dir}/${match[2]}`,
          };
          break;
        }
      } catch (error) {
        lastIndexError = error;
      }
    }
    if (!release) {
      throw new Error(
        `无法获取 Node.js 官方下载清单：${lastIndexError instanceof Error ? lastIndexError.message : "未匹配 win-x64 包"}`,
      );
    }
    const runtimeDir = path.join(appDataDir(), "runtime");
    const downloadsDir = path.join(runtimeDir, "downloads");
    const stagingDir = path.join(runtimeDir, `staging-${Date.now()}`);
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    const zipPath = path.join(downloadsDir, release.filename);
    try {
      const zip = await downloadBuffer(release.url);
      const digest = crypto.createHash("sha256").update(zip).digest("hex");
      if (digest !== release.sha256) {
        throw new Error(`Node.js 安装包校验失败（${release.filename}）`);
      }
      fs.writeFileSync(zipPath, zip);

      let tar = spawnSync("tar", ["-xf", zipPath, "-C", stagingDir], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 120000,
      });
      let extracted = tar.status === 0 ? findNodeDir(stagingDir) : null;
      if (!extracted) {
        spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${stagingDir.replace(/'/g, "''")}' -Force`,
          ],
          { encoding: "utf8", windowsHide: true, timeout: 120000 },
        );
        extracted = findNodeDir(stagingDir);
      }
      if (!extracted) throw new Error("Node.js 安装包解压失败");
      const target = managedNodeDir();
      fs.rmSync(target, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.renameSync(extracted, target);
      } catch {
        fs.cpSync(extracted, target, { recursive: true });
      }
      const installed = probeNodeExecutable(managedNodeExe());
      if (!installed) throw new Error("Node.js 安装后无法运行");
      return `已安装 Node.js ${installed.version} 到 ${target}`;
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      fs.rmSync(zipPath, { force: true });
    }
  })();
  try {
    return await nodeInstallPromise;
  } finally {
    nodeInstallPromise = null;
  }
}

async function installCliModules(): Promise<string> {
  if (embeddedCliMode()) return "查价 CLI 依赖模块已内置，无需安装";
  const repoRoot = resolveRepoRoot();
  if (!repoRoot) throw new Error("未找到查价 CLI 目录（src/cli.js），无法安装依赖模块");
  const missing = ["playwright-core", "pdf-parse"].filter(
    (name) => !fs.existsSync(path.join(repoRoot, "node_modules", name, "package.json")),
  );
  if (missing.length === 0) return "CLI 依赖模块已安装（playwright-core、pdf-parse）";
  const node = findNodeInfo();
  if (!node.sufficient || !node.path) throw new Error("请先安装 Node.js ≥ 22，再安装依赖模块");
  const nodeDir = path.dirname(node.path);
  const npmCli = path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  let result: CommandResult;
  if (fs.existsSync(npmCli)) {
    result = await runProcess(
      node.path,
      [npmCli, "install", "--omit=dev", "--no-audit", "--no-fund"],
      { cwd: repoRoot, timeoutMs: 240000 },
    );
  } else if (process.platform === "win32") {
    result = await runProcess(
      "npm.cmd",
      ["install", "--omit=dev", "--no-audit", "--no-fund"],
      { cwd: repoRoot, timeoutMs: 240000, shell: true },
    );
  } else {
    result = await runProcess("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], {
      cwd: repoRoot,
      timeoutMs: 240000,
    });
  }
  if (!result.ok) {
    const detail = result.error || result.stderr || result.stdout || `退出码 ${result.code ?? "未知"}`;
    throw new Error(`安装依赖模块失败：${firstLine(detail)}`);
  }
  return "CLI 依赖模块安装完成";
}

async function installEdge(): Promise<string> {
  if (findBrowserExecutable()) return "本机已有可用 Edge / Chrome";
  if (process.platform !== "win32") {
    throw new Error(`请手动安装 Edge 或 Chrome：${EDGE_DOWNLOAD_URL}`);
  }
  const where = spawnSync("where.exe", ["winget"], { encoding: "utf8", windowsHide: true });
  if (where.status !== 0 || !(where.stdout || "").trim()) {
    throw new Error(`未找到 winget，请手动安装 Microsoft Edge：${EDGE_DOWNLOAD_URL}`);
  }
  const result = await runProcess(
    "winget",
    [
      "install",
      "--id",
      "Microsoft.Edge",
      "-e",
      "--silent",
      "--accept-package-agreements",
      "--accept-source-agreements",
    ],
    { timeoutMs: 300000 },
  );
  if (!result.ok) {
    const detail = result.error || result.stderr || result.stdout || `退出码 ${result.code ?? "未知"}`;
    throw new Error(`自动安装 Edge 失败：${firstLine(detail)}。可手动下载：${EDGE_DOWNLOAD_URL}`);
  }
  return "Microsoft Edge 安装完成";
}

export async function installSystemComponent(component: string): Promise<string> {
  if (component === "node") return installManagedNode();
  if (component === "modules") return installCliModules();
  if (component === "browser") return installEdge();
  throw new Error("不支持的依赖组件（可选 node / modules / browser）");
}

export async function openLoginWindow(): Promise<{ summary: string; profileDir: string }> {
  const embedded = embeddedCliMode();
  if (!embedded) {
    const repoRoot = resolveRepoRoot();
    if (!repoRoot) throw new Error("未找到查价 CLI 目录（src/cli.js），无法打开登录窗口");
    const node = findNodeInfo();
    if (!node.sufficient || !node.path) throw new Error("缺少 Node.js ≥ 22，请先自动安装/手动安装 Node.js");
  }
  const browserPath = findBrowserExecutable();
  if (!browserPath) throw new Error(`未找到 Edge / Chrome，请先安装浏览器：${EDGE_DOWNLOAD_URL}`);
  const profileDir = path.join(cliWorkspaceDir(), ".lcsc-profile");
  if (loginWindowIsOpen()) {
    return { summary: "登录窗口已打开，请完成登录后关闭窗口，再点「重新检测」", profileDir };
  }
  const invocation = resolveCliInvocation(
    ["login-open", "--profile", profileDir],
    process.env.LCSC_BROWSER_PATH ? {} : { LCSC_BROWSER_PATH: browserPath },
  );
  if (!invocation) throw new Error("未找到查价 CLI（src/cli.js），无法打开登录窗口");
  loginWindowStarting = true;
  let child: ChildProcess;
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    loginWindowStarting = false;
    throw new Error(`打开立创登录窗口失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let stdout = "";
  let stderr = "";
  let started: { ok: boolean; error?: string };
  try {
    started = await (async () => {
      const { promise, resolve } = Promise.withResolvers<{ ok: boolean; error?: string }>();
      let settled = false;
      const finish = (value: { ok: boolean; error?: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, error: "打开登录窗口超时" });
        try {
          child.kill();
        } catch {
          // ignore
        }
      }, 25000);
      timer.unref?.();
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const line = stdout.split(/\r?\n/).find((item) => item.trim().startsWith("{"));
        if (!line) return;
        const payload = parseJsonPayload(stdout);
        if (payload?.opened === true) finish({ ok: true });
        else if (payload && payload.ok === false) {
          finish({ ok: false, error: typeof payload.error === "string" ? payload.error : "启动登录窗口失败" });
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => finish({ ok: false, error: error.message }));
      child.on("exit", (code) => {
        if (code !== 0) finish({ ok: false, error: firstLine(stderr) || `登录窗口进程退出（${code}）` });
      });
      return promise;
    })();
  } finally {
    loginWindowStarting = false;
  }
  if (!started.ok) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    throw new Error(`打开立创登录窗口失败：${started.error || "未知错误"}`);
  }
  loginWindowProcess = child;
  child.stdout?.removeAllListeners();
  child.stderr?.removeAllListeners();
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.on("exit", () => {
    if (loginWindowProcess === child) loginWindowProcess = null;
  });
  child.unref();
  return {
    summary: "已打开立创登录窗口；请登录后关闭窗口，再回到软件点「重新检测」",
    profileDir,
  };
}

/** Exposed for tests/diagnostics: current Node binary chosen for the CLI. */
export function activeNodeBin(): string {
  return resolveNodeBin();
}
