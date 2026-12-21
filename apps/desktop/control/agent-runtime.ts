/**
 * Embedded PI-agent runtime:
 * - Runs the locally installed `pi` CLI in RPC mode (long-lived child process).
 *
 * The helper only assists with explanation/drafting. Material prices, stock and decisions
 * stay in the control API / lcsc-lookup path; never let an AI answer mutate review items.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface AgentConfig {
  piModel: string;
}

export interface PublicAgentConfig {
  piModel: string;
}

export interface AgentRuntimeStatus {
  piAvailable: boolean;
  piVersion: string;
  piError?: string;
  config: PublicAgentConfig;
}

export interface AgentRunResult {
  provider: "pi";
  text: string;
  meta: string;
}

export interface AgentTestOptions {
  piModel?: string;
}

export interface AgentTestResult {
  ok: boolean;
  provider: string;
  message: string;
  latencyMs: number;
  text?: string;
}

const PI_ENV_KEYS = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_TOOL_CALL_ID",
  "PI_TOUCH_ID",
  "PI_TOUCH_SOCK",
  "PI_TERMINAL_OWNER_PID",
  "PI_TOOL_NAME",
  "PI_TOUCH_SYNC",
];

const PI_RPC_ARGS = [
  "--mode",
  "rpc",
  "--no-session",
  "--no-tools",
  "--no-context-files",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-mcp",
];

const PI_PROMPT_TIMEOUT_MS = 90_000;

function cleanPiEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of PI_ENV_KEYS) delete env[key];
  return env;
}

function piCommand(): string {
  const raw = process.env.LCSC_PI_BIN?.trim() || "pi";
  return /\s/.test(raw) && !raw.startsWith('"') ? `"${raw}"` : raw;
}

function sanitizeSecretText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, "<***>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 420);
}

function errorText(err: unknown): string {
  return sanitizeSecretText(err instanceof Error ? err.message : String(err));
}

function configFilePath(): string {
  const override = process.env.LCSC_AGENT_CONFIG?.trim();
  if (override) return path.resolve(override);
  const base = process.env.LCSC_APP_DATA?.trim()
    || path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), "LCSC-ReviewDesk");
  return path.join(base, "agent-config.json");
}

function envDefaults(): AgentConfig {
  return {
    piModel: process.env.LCSC_PI_MODEL?.trim() || "",
  };
}

function readSavedConfig(): Partial<AgentConfig> {
  try {
    const raw = JSON.parse(fs.readFileSync(configFilePath(), "utf8")) as Record<string, unknown>;
    const out: Partial<AgentConfig> = {};
    if (typeof raw.piModel === "string") out.piModel = raw.piModel.trim();
    return out;
  } catch {
    return {};
  }
}

function writeSavedConfig(cfg: AgentConfig): void {
  const file = configFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ piModel: cfg.piModel }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function publicConfig(cfg: AgentConfig): PublicAgentConfig {
  return { piModel: cfg.piModel };
}

function extractMessageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

interface PiDetectResult {
  available: boolean;
  version: string;
  error?: string;
}

class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private model: string;
  private buffer = "";
  private stderr = "";
  private seq = 0;
  private current: {
    id: string;
    text: string;
    finalText: string;
    errorText: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: (value: string) => void;
    reject: (err: Error) => void;
  } | null = null;

  constructor(private readonly cwd: string, model: string) {
    this.model = model;
  }

  private failCurrent(err: Error): void {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    clearTimeout(cur.timer);
    cur.reject(err);
  }

  private finishCurrent(): void {
    const cur = this.current;
    if (!cur) return;
    this.current = null;
    clearTimeout(cur.timer);
    const text = (cur.finalText || cur.text).trim();
    if (text) {
      cur.resolve(text);
      return;
    }
    cur.reject(new Error(cur.errorText ? `PI-agent 调用失败：${cur.errorText}` : "PI-agent 返回空回复"));
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    this.buffer = "";
    this.stderr = "";
    const args = [...PI_RPC_ARGS];
    if (this.model) args.push("--model", this.model);
    const child = spawn(piCommand(), args, {
      cwd: this.cwd,
      shell: true,
      windowsHide: true,
      env: cleanPiEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) this.handleLine(line);
        nl = this.buffer.indexOf("\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.stderr = `${this.stderr}${chunk}`.slice(-2000);
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.failCurrent(new Error(`无法启动本机 PI-agent（pi）：${err.message}`));
    });
    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      const detail = this.stderr.trim() || `退出码 ${code ?? "unknown"}`;
      this.failCurrent(new Error(`PI-agent 进程已退出：${sanitizeSecretText(detail)}`));
    });
    return child;
  }

  private handleLine(line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const cur = this.current;
    if (!cur) return;
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "response" && event.id === cur.id) {
      if (event.success === false) {
        const err = typeof event.error === "string" ? event.error : "PI-agent 拒绝了请求";
        cur.errorText = sanitizeSecretText(err);
        this.failCurrent(new Error(cur.errorText));
      }
      return;
    }
    if (type === "message_update") {
      const update = event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (update?.type === "text_delta" && typeof update.delta === "string") cur.text += update.delta;
      return;
    }
    if (type === "message_end") {
      const message = event.message as { role?: string; errorMessage?: string } | undefined;
      if (message?.role === "assistant") {
        const text = extractMessageText(message).trim();
        if (text) cur.finalText = text;
        if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
          cur.errorText = sanitizeSecretText(message.errorMessage);
        }
      }
      return;
    }
    if (type === "agent_settled" || type === "agent_end") {
      this.finishCurrent();
    }
  }

  async prompt(text: string, timeoutMs = PI_PROMPT_TIMEOUT_MS): Promise<string> {
    if (this.current) throw new Error("PI-agent 正在处理上一条消息，请稍候");
    const child = this.ensureProcess();
    const id = `p${++this.seq}`;
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.current) return;
        this.current = null;
        try {
          child.kill();
        } catch {
          // ignore
        }
        if (this.child === child) this.child = null;
        reject(new Error("PI-agent 超过 90 秒未回复，已终止本次调用"));
      }, timeoutMs);
      this.current = { id, text: "", finalText: "", errorText: "", timer, resolve, reject };
      const payload = JSON.stringify({ id, type: "prompt", message: text });
      try {
        child.stdin.write(`${payload}\n`);
      } catch (err) {
        this.failCurrent(new Error(`PI-agent 输入失败：${errorText(err)}`));
      }
    });
  }

  close(): void {
    const child = this.child;
    this.child = null;
    this.failCurrent(new Error("AI Agent 已关闭"));
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }
}

async function detectPiVersion(): Promise<PiDetectResult> {
  return await new Promise<PiDetectResult>((resolve) => {
    let settled = false;
    const done = (result: PiDetectResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(piCommand(), ["--version"], {
        shell: true,
        windowsHide: true,
        env: cleanPiEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ available: false, version: "", error: errorText(err) });
      return;
    }
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      done({ available: false, version: "", error: "检测 pi --version 超时" });
    }, 6000);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      out += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      err += chunk.toString();
    });
    child.on("error", (e) => {
      done({ available: false, version: "", error: `未检测到 pi 命令：${e.message}` });
    });
    child.on("exit", (code) => {
      if (code === 0 && out.trim()) {
        done({ available: true, version: out.trim().split(/\r?\n/)[0].trim() });
      } else {
        done({
          available: false,
          version: "",
          error: sanitizeSecretText(err.trim() || `pi --version 退出码 ${code ?? "unknown"}`),
        });
      }
    });
  });
}

export class AgentRuntime {
  private cfg: AgentConfig;
  private piDetected: { at: number; result: PiDetectResult } | null = null;
  private piProcess: PiRpcProcess | null = null;
  private piProcessModel: string | null = null;

  constructor(private readonly cwd: string) {
    this.cfg = { ...envDefaults(), ...readSavedConfig() };
  }

  publicConfig(): PublicAgentConfig {
    return publicConfig(this.cfg);
  }

  updateConfig(patch: Record<string, unknown>): PublicAgentConfig {
    const next = { ...this.cfg };
    if (typeof patch.piModel === "string") next.piModel = patch.piModel.trim().slice(0, 200);
    this.cfg = next;
    writeSavedConfig(next);
    return this.publicConfig();
  }

  private overridesToConfig(overrides: AgentTestOptions): AgentConfig {
    const cfg = { ...this.cfg };
    if (typeof overrides.piModel === "string") cfg.piModel = overrides.piModel.trim().slice(0, 200);
    return cfg;
  }

  async detectPi(force = false): Promise<PiDetectResult> {
    if (!force && this.piDetected && Date.now() - this.piDetected.at < 15_000) {
      return this.piDetected.result;
    }
    const result = await detectPiVersion();
    this.piDetected = { at: Date.now(), result };
    return result;
  }

  private getPiProcess(model: string): PiRpcProcess {
    if (this.piProcess && this.piProcessModel !== model) {
      this.piProcess.close();
      this.piProcess = null;
      this.piProcessModel = null;
    }
    if (!this.piProcess) {
      this.piProcess = new PiRpcProcess(this.cwd, model);
      this.piProcessModel = model;
    }
    return this.piProcess;
  }

  private async runPi(text: string, cfg: AgentConfig, timeoutMs: number): Promise<string> {
    const detected = await this.detectPi();
    if (!detected.available) throw new Error(detected.error || "未检测到本机 PI-agent（pi 命令）");
    return await this.getPiProcess(cfg.piModel).prompt(text, timeoutMs);
  }

  async reviewMaterial(prompt: string): Promise<string> {
    const detected = await this.detectPi();
    if (!detected.available) throw new Error("未检测到 PI-agent，请在设置中检查 AI 连接。");
    // No shared chat history, extensions, files or tools for a component check.
    const isolated = new PiRpcProcess(this.cwd, this.cfg.piModel);
    try {
      return await isolated.prompt(prompt, PI_PROMPT_TIMEOUT_MS);
    } finally {
      isolated.close();
    }
  }

  async status(): Promise<AgentRuntimeStatus> {
    const pi = await this.detectPi();
    return {
      piAvailable: pi.available,
      piVersion: pi.version,
      piError: pi.error,
      config: this.publicConfig(),
    };
  }

  async test(options: AgentTestOptions = {}): Promise<AgentTestResult> {
    const startedAt = Date.now();
    const cfg = this.overridesToConfig(options);
    try {
      const text = await this.runPi("只回复：PI_AGENT_OK", cfg, 45_000);
      return {
        ok: true,
        provider: "pi",
        message: `PI-agent 可用${cfg.piModel ? `（${cfg.piModel}）` : "（pi 默认模型）"}，回复：${text.slice(0, 80)}`,
        latencyMs: Date.now() - startedAt,
        text,
      };
    } catch (err) {
      return {
        ok: false,
        provider: "pi",
        message: errorText(err),
        latencyMs: Date.now() - startedAt,
      };
    }
  }

  async chat(message: string, context: string, onProgress?: (text: string) => void): Promise<AgentRunResult> {
    const pi = await this.detectPi();
    if (!pi.available) {
      throw new Error(pi.error || "未检测到本机 PI-agent，请先安装并配置 pi 命令");
    }
    const prompt =
      "你是嵌在「BOM tools」里的辅助 AI，只负责解释当前项目数据、核对依据、起草沟通/变更说明。" +
      "不要编造价格、库存、料号或数据手册结论；不确定时明确说需要查价/人工确认。不要声称已修改评审决策或文件。\n\n" +
      "【当前项目上下文】\n" +
      context +
      "\n\n【用户问题】\n" +
      message;
    onProgress?.(`正在调用本机 PI-agent${this.cfg.piModel ? `（模型 ${this.cfg.piModel}）` : "（pi 默认模型）"}…`);
    const text = await this.runPi(prompt, this.cfg, PI_PROMPT_TIMEOUT_MS);
    return {
      provider: "pi",
      text,
      meta: `PI-agent ${pi.version || ""}${this.cfg.piModel ? ` · ${this.cfg.piModel}` : " · 默认模型"}`.trim(),
    };
  }

  close(): void {
    this.piProcess?.close();
    this.piProcess = null;
    this.piProcessModel = null;
  }
}

export function createAgentRuntime(options: { cwd: string }): AgentRuntime {
  return new AgentRuntime(options.cwd);
}
