// BrowserSkill（bsk CLI）引擎：驱动用户已登录的 Chromium。
// 依赖仓库里安装的 .agents/skills/browser-skill 以及本机 `bsk` CLI + 已连接的浏览器扩展。
// 工作方式：bsk open 打开 URL → bsk evaluate 在页面里执行抽取函数（--unverified 只读脚本）→ bsk close。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractSearchPage, extractDetailPage, extractCatalogPage } from '../lcsc/extract.js';
import { normalizeSearchPayload, normalizeDetailPayload } from '../lcsc/parse.js';
import { sleep } from '../util.js';

const CATALOG_URL = 'https://www.szlcsc.com/catalog.html';

const execFileAsync = promisify(execFile);

export function bskEnv(extra = {}) {
  return { ...process.env, BSK_AUTO_START: '0', ...extra };
}

async function runBsk(args, { bin, env, timeout = 30000 } = {}) {
  const { stdout, stderr } = await execFileAsync(bin || process.env.BSK_BIN || 'bsk', args, {
    env: env || bskEnv(),
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function tryParseJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function deepFindByKey(obj, pattern, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return undefined;
  for (const [key, value] of Object.entries(obj)) {
    if (pattern.test(key) && value != null && (typeof value === 'string' || typeof value === 'number')) return String(value);
  }
  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      const found = deepFindByKey(value, pattern, depth + 1);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function extractValue(parsed) {
  if (parsed == null) return undefined;
  if (typeof parsed !== 'object') return parsed;
  for (const key of ['value', 'result', 'data', 'output']) {
    if (key in parsed) {
      const val = parsed[key];
      if (val && typeof val === 'object') {
        for (const inner of ['value', 'result']) {
          if (inner in val) return val[inner];
        }
      }
      return val;
    }
  }
  if ('rows' in parsed || 'url' in parsed || 'specs' in parsed) return parsed;
  return undefined;
}

/** 查询 bsk 是否已连接浏览器（不自动启动 daemon，避免干扰用户环境）。 */
export async function bskStatus({ bin, env, timeout = 8000 } = {}) {
  try {
    const { stdout } = await runBsk(['browsers', '--json'], { bin, env, timeout });
    const parsed = tryParseJson(stdout);
    if (parsed) {
      const list = Array.isArray(parsed) ? parsed : parsed.browsers || parsed.items || parsed.data?.browsers || parsed.data || [];
      const browsers = Array.isArray(list) ? list : [];
      return { connected: browsers.length > 0, browsers, raw: stdout.trim() };
    }
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const text = lines.join('\n');
    const connected = Boolean(text) && !/no browsers connected|没有已连接|\(no browsers connected\)/i.test(text);
    return { connected, browsers: [], raw: text };
  } catch (error) {
    const parsedOut = tryParseJson(error.stdout);
    const detail =
      (parsedOut && (parsedOut.message || parsedOut.error)) ||
      String(error.stderr || error.stdout || error.message || '').trim().split(/\r?\n/)[0] ||
      '未知错误';
    return { connected: false, browsers: [], raw: String(detail), error: String(detail).split(':')[0] };
  }
}

export class BskEngine {
  constructor({ scope = `lcsc-finder-${process.pid}-${Date.now().toString(36)}`, bin = process.env.BSK_BIN || 'bsk', env = bskEnv(), logger = () => {}, browser = process.env.BSK_BROWSER || '' } = {}) {
    this.scope = scope;
    this.bin = bin;
    this.env = env;
    this.logger = logger;
    this.browser = browser;
    this.sessionId = null;
    this.contextId = null;
    this.started = false;
    this.name = 'bsk';
  }

  async start() {
    const status = await bskStatus({ bin: this.bin, env: this.env });
    if (!status.connected) {
      throw new Error(`bsk 没有已连接的浏览器（${status.error || status.raw || '请确认浏览器已打开、扩展已连接并通过 bsk doctor 检查'}）`);
    }
    this.started = true;
  }

  async run(args, { timeout = 30000, allowFailure = false } = {}) {
    try {
      return await runBsk([...args, '--scope', this.scope, '--json'], { bin: this.bin, env: this.env, timeout });
    } catch (error) {
      if (allowFailure) return { stdout: error.stdout || '', stderr: error.stderr || error.message || '', failed: true };
      const detail = String(error.stderr || error.stdout || error.message || '').trim();
      throw new Error(`bsk ${args[0]} 失败：${detail.split(/\r?\n/).slice(0, 3).join(' | ') || '未知错误'}`);
    }
  }

  parseState(stdout) {
    const parsed = tryParseJson(stdout);
    if (parsed) {
      const sid = deepFindByKey(parsed, /^session(_id|Id|ID)?$/);
      const ctx = deepFindByKey(parsed, /^context(_id|Id|ID)?$/);
      const obs = deepFindByKey(parsed, /^observation(_id|Id|ID)?$/);
      return { parsed, sid, ctx, obs };
    }
    const text = String(stdout || '');
    const sid = (text.match(/session[=:]\s*([A-Za-z0-9_-]+)/i) || [])[1];
    const ctx = (text.match(/ctx=([A-Za-z0-9_-]+)/) || [])[1];
    const obs = (text.match(/obs=([A-Za-z0-9_-]+)/) || [])[1];
    return { parsed: undefined, sid, ctx, obs };
  }

  async open(url) {
    const args = ['open', url];
    if (this.browser) args.push('--browser', this.browser);
    const { stdout } = await this.run(args, { timeout: 45000 });
    const state = this.parseState(stdout);
    if (state.sid) this.sessionId = state.sid;
    if (state.ctx) this.contextId = state.ctx;
    await sleep(500);
    return state;
  }

  async evaluate(fn) {
    const expression = `(${fn.toString()})()`;
    const base = ['evaluate', expression];
    if (this.sessionId) base.push('--session', this.sessionId);
    if (this.contextId) base.push('--context', this.contextId);
    base.push('--unverified', '--timeout', '60s');
    let res = await this.run(base, { timeout: 70000, allowFailure: true });
    if (res.failed && this.contextId) {
      // 某些版本下 evaluate 不接受 --context（或无共享标签上下文），去掉后重试一次
      const retryArgs = ['evaluate', expression, ...(this.sessionId ? ['--session', this.sessionId] : []), '--unverified', '--timeout', '60s'];
      res = await this.run(retryArgs, { timeout: 70000, allowFailure: false });
    } else if (res.failed) {
      const detail = String(res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(0, 3).join(' | ');
      throw new Error(`bsk evaluate 失败：${detail || '未知错误'}`);
    }
    const parsed = tryParseJson(res.stdout);
    const value = extractValue(parsed);
    if (value === undefined) {
      throw new Error(`bsk evaluate 返回无法解析的结果：${String(res.stdout || '').slice(0, 200)}`);
    }
    return typeof value === 'string' ? JSON.parse(value) : value;
  }

  async fetchSearch(url) {
    await this.open(url);
    const payload = await this.evaluate(extractSearchPage);
    return normalizeSearchPayload(payload);
  }

  async fetchDetail(url) {
    await this.open(url);
    const payload = await this.evaluate(extractDetailPage);
    return normalizeDetailPayload(payload);
  }

  async fetchCatalog() {
    await this.open(CATALOG_URL);
    return this.evaluate(extractCatalogPage);
  }

  async close() {
    if (!this.started) return;
    try {
      await this.run(['close'], { timeout: 15000, allowFailure: true });
    } catch {
      /* ignore */
    }
    this.started = false;
  }
}
