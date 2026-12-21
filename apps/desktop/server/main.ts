import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createControlEngine, type ControlEngine } from "../control/control-server";
import { ensurePdfDomGlobals } from "../control/pdf-dom";
import embeddedAssets from "virtual:embedded-assets";

interface EmbeddedAsset {
  contentType: string;
  body: string;
}

const APP_TITLE = "BOM tools";
const DEFAULT_PORT = 5180;
const EXIT_GRACE_MS = 4000;
const NO_UI_TIMEOUT_MS = 30000;
const assets = embeddedAssets as unknown as Record<string, EmbeddedAsset>;

interface CliOptions {
  serverOnly: boolean;
  port: number | null;
}

function parsePort(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`无效端口：${value}`);
  return n;
}

function parseArgs(argv: string[]): CliOptions {
  let serverOnly = process.env.LCSC_APP_SERVER_ONLY === "1";
  let port: number | null = null;
  if (process.env.LCSC_DESKTOP_PORT) port = parsePort(process.env.LCSC_DESKTOP_PORT);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--server-only" || arg === "--no-ui") {
      serverOnly = true;
    } else if (arg === "--port") {
      const next = argv[i + 1];
      if (next === undefined) throw new Error("--port 需要一个端口号");
      port = parsePort(next);
      i += 1;
    } else if (arg.startsWith("--port=")) {
      port = parsePort(arg.slice("--port=".length));
    }
  }
  return { serverOnly, port };
}

function resolveDataDir(): string {
  if (process.env.LCSC_APP_DATA) return process.env.LCSC_APP_DATA;
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "LCSC-ReviewDesk");
}

const dataDir = resolveDataDir();
const profileDir = process.env.LCSC_APP_PROFILE_DIR || path.join(dataDir, "edge-profile");
const logPath = process.env.LCSC_APP_LOG || path.join(dataDir, "logs", "app.log");
const portFile = process.env.LCSC_PORT_FILE || path.join(dataDir, "port.txt");

async function runEmbeddedCli(args: string[]): Promise<number> {
  ensurePdfDomGlobals();
  // Must stay dynamic: Playwright/pdf.js initialize when imported and need the
  // PDF DOM globals prepared above; static imports execute too early.
  const { main: runCli } = await import("../../../src/cli.js");
  return await runCli(args);
}

function appendLog(line: string): void {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, line);
  } catch {
    // logging must never take the app down
  }
}

function log(message: string): void {
  appendLog(`[${new Date().toISOString()}] ${message}\n`);
}

function initLog(): void {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const stat = fs.statSync(logPath);
    if (stat.size > 512 * 1024) fs.truncateSync(logPath, 0);
  } catch {
    // first launch: file does not exist yet
  }
}

function showErrorDialog(message: string): void {
  if (process.env.LCSC_APP_NO_DIALOG === "1" || process.platform !== "win32") return;
  try {
    const safe = message.replace(/'/g, "''").replace(/\r?\n/g, " ").slice(0, 500);
    const script =
      "Add-Type -AssemblyName System.Windows.Forms; " +
      `[System.Windows.Forms.MessageBox]::Show('${safe}', '${APP_TITLE}', 'OK', 'Error') | Out-Null`;
    const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", script], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // best effort only
  }
}

let shutdownRequested = false;
let listeningPort: number | null = null;
let engine: ControlEngine | null = null;
let server: http.Server | null = null;

function removePortFile(): void {
  try {
    if (listeningPort === null) return;
    if (fs.readFileSync(portFile, "utf8").trim() === String(listeningPort)) {
      fs.rmSync(portFile, { force: true });
    }
  } catch {
    // ignore missing/stale port file
  }
}

function shutdown(code = 0): void {
  if (shutdownRequested) return;
  shutdownRequested = true;
  log(`shutdown (${code})`);
  try {
    engine?.close();
  } catch {
    // ignore close errors
  }
  removePortFile();
  const finish = () => process.exit(code);
  if (!server || !server.listening) {
    finish();
    return;
  }
  try {
    server.close(finish);
  } catch {
    finish();
  }
  const guard = setTimeout(finish, 1500);
  guard.unref?.();
}

function fatal(message: string, code = 1): never {
  log(`FATAL: ${message}`);
  showErrorDialog(message);
  process.exit(code);
}

function listenOn(target: http.Server, port: number): Promise<boolean> {
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const onError = (err: NodeJS.ErrnoException) => {
    target.off("listening", onListening);
    if (err.code === "EADDRINUSE") resolve(false);
    else reject(err);
  };
  const onListening = () => {
    target.off("error", onError);
    resolve(true);
  };
  target.once("error", onError);
  target.once("listening", onListening);
  target.listen(port, "127.0.0.1");
  return promise;
}

/** Probe /api/summary to distinguish an existing instance of this app from an unrelated listener. */
function probeExisting(port: number): Promise<"lcsc" | "other" | "none"> {
  const { promise, resolve } = Promise.withResolvers<"lcsc" | "other" | "none">();
  let settled = false;
  const done = (value: "lcsc" | "other" | "none") => {
    if (settled) return;
    settled = true;
    resolve(value);
  };
  const req = http.get(
    { host: "127.0.0.1", port, path: "/api/summary", timeout: 800 },
    (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > 64 * 1024) req.destroy();
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          done("other");
          return;
        }
        try {
          const data = JSON.parse(body) as { project?: unknown; counts?: unknown };
          done(data && typeof data === "object" && data.project && data.counts ? "lcsc" : "other");
        } catch {
          done("other");
        }
      });
    },
  );
  req.on("timeout", () => {
    req.destroy();
    done("other");
  });
  req.on("error", (err: NodeJS.ErrnoException) => {
    done(err.code === "ECONNREFUSED" ? "none" : "other");
  });
  return promise;
}

function findBrowserExecutable(): string | null {
  const override = process.env.LCSC_BROWSER_PATH;
  if (override && fs.existsSync(override)) return override;
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = process.env.LOCALAPPDATA || "";
  const candidates = [
    pf86 ? path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    pf ? path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    local ? path.join(local, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    pf ? path.join(pf, "Google", "Chrome", "Application", "chrome.exe") : "",
    pf86 ? path.join(pf86, "Google", "Chrome", "Application", "chrome.exe") : "",
    local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Open the local review desk as a standalone app window (Edge/Chrome app mode), falling back to the default browser. */
function launchBrowser(url: string): boolean {
  const executable = findBrowserExecutable();
  if (executable) {
    try {
      fs.mkdirSync(profileDir, { recursive: true });
      const args = [
        `--app=${url}`,
        "--window-size=1320,840",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--disable-sync",
        "--disable-session-crashed-bubble",
      ];
      const child = spawn(executable, args, { detached: true, stdio: "ignore" });
      child.on("error", (err) => log(`browser spawn error: ${err.message}`));
      child.unref();
      log(`browser launched: ${executable}`);
      return true;
    } catch (err) {
      log(`browser launch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  log("Edge/Chrome not found; falling back to default browser");
  try {
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "start", "", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => log(`fallback browser error: ${err.message}`));
    child.unref();
    return true;
  } catch (err) {
    log(`fallback browser failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = req.url ?? "/";
  if (url.startsWith("/api/")) {
    if (!engine) {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "服务尚未就绪" }));
      return;
    }
    await engine.handleApi(req, res);
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(url, "http://127.0.0.1").pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad Request");
    return;
  }
  const index = assets["/index.html"];
  if (!index) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("静态资源缺失");
    return;
  }
  if (pathname === "/" || pathname === "/index.html") {
    const html = engine ? engine.injectUiToken(index.body) : index.body;
    res.writeHead(200, { "Content-Type": index.contentType, "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : html);
    return;
  }
  const asset = assets[pathname];
  if (asset) {
    res.writeHead(200, {
      "Content-Type": asset.contentType,
      "Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : asset.body);
    return;
  }
  if (pathname.startsWith("/assets/")) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const html = engine ? engine.injectUiToken(index.body) : index.body;
  res.writeHead(200, { "Content-Type": index.contentType, "Cache-Control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : html);
}

async function main(): Promise<void> {
  initLog();
  const options = parseArgs(process.argv.slice(2));
  log(`start ${APP_TITLE} · node=${process.version} · args=${JSON.stringify(process.argv.slice(2))}`);

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      log(`request error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "内部错误" }));
      } else {
        res.end();
      }
    });
  });
  server = httpServer;

  let port: number | null = null;
  if (options.port !== null) {
    if (options.port === 0) {
      if (!(await listenOn(httpServer, 0))) fatal("无法监听随机端口");
      port = (httpServer.address() as AddressInfo).port;
    } else {
      const ok = await listenOn(httpServer, options.port);
      if (!ok) {
        const existing = await probeExisting(options.port);
        if (existing === "lcsc" && !options.serverOnly) {
          const url = `http://127.0.0.1:${options.port}/`;
          log(`existing instance detected on ${options.port}; opening ${url}`);
          launchBrowser(url);
          process.exit(0);
        }
        fatal(`端口 ${options.port} 已被占用`);
      }
      port = options.port;
    }
  } else {
    const existing = await probeExisting(DEFAULT_PORT);
    if (existing === "lcsc") {
      const url = `http://127.0.0.1:${DEFAULT_PORT}/`;
      log(`existing instance detected on ${DEFAULT_PORT}; opening ${url}`);
      if (!options.serverOnly) launchBrowser(url);
      process.exit(0);
    }
    if (await listenOn(httpServer, DEFAULT_PORT)) {
      port = DEFAULT_PORT;
    } else {
      for (let candidate = DEFAULT_PORT + 1; candidate <= DEFAULT_PORT + 20; candidate += 1) {
        if (await listenOn(httpServer, candidate)) {
          port = candidate;
          break;
        }
      }
      if (port === null) fatal(`端口 ${DEFAULT_PORT}–${DEFAULT_PORT + 20} 均被占用，无法启动`);
      log(`port ${DEFAULT_PORT} unavailable; using ${port}`);
    }
  }
  listeningPort = port;
  const url = `http://127.0.0.1:${port}/`;

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(portFile, String(port));
  } catch (err) {
    log(`port file write failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  engine = createControlEngine({
    sessionFile: path.join(dataDir, "session-state.json"),
    autoExitOnUiClose: !options.serverOnly,
    exitGraceMs: EXIT_GRACE_MS,
    noUiTimeoutMs: options.serverOnly ? undefined : NO_UI_TIMEOUT_MS,
    onUiConnected: () => log("UI connected"),
    onAllClientsGone: () => {
      log("UI closed; exiting after grace period");
      shutdown(0);
    },
    onNoUiConnected: () => {
      log("no UI connected before timeout");
      showErrorDialog("应用窗口未能在 30 秒内打开。请确认已安装 Microsoft Edge 或 Google Chrome，并查看日志：" + logPath);
      shutdown(1);
    },
  });

  if (options.serverOnly) {
    log(`server-only listening on ${url}`);
  } else {
    const launched = launchBrowser(url);
    if (!launched) {
      showErrorDialog("无法打开浏览器窗口，请查看日志：" + logPath);
      shutdown(1);
    }
  }
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("uncaughtException", (err) => {
  log(`uncaughtException: ${err.stack ?? err.message}`);
});
process.on("unhandledRejection", (reason) => {
  log(`unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
});

const entryArgs = process.argv.slice(2);
const entryPromise = entryArgs[0] === "--lcsc-cli"
  ? runEmbeddedCli(entryArgs.slice(1)).then(
      (code) => {
        process.exitCode = code;
      },
      (err: unknown) => {
        console.error(`\n出错了：${err instanceof Error ? err.message : String(err)}`);
        if (process.env.LCSC_DEBUG && err instanceof Error) console.error(err.stack || "");
        process.exitCode = 1;
      },
    )
  : main().catch((err: unknown) => {
      const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
      log(`FATAL: ${message}`);
      showErrorDialog("启动失败：" + (err instanceof Error ? err.message : String(err)) + "\n日志：" + logPath);
      process.exit(1);
    });
void entryPromise;
