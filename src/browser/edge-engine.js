// 自带浏览器引擎：Playwright 驱动本机 Edge/Chrome（持久化 profile，可保留登录态）。
// 注意：立创商城的 static CDN 会对 headless 浏览器返回 HTTP 567，导致页面无样式/脚本，
// 所以默认必须有头（headed）启动；--headless 仅供调试。

import { chromium } from 'playwright-core';
import { extractSearchPage, extractDetailPage, extractCatalogPage } from '../lcsc/extract.js';
import { normalizeSearchPayload, normalizeDetailPayload } from '../lcsc/parse.js';
import { sleep } from '../util.js';

const SEARCH_ROW_SELECTOR = 'section[data-spm="zy"], script[src*="TCaptcha"], script[src*="captcha.qq.com"]';
const DETAIL_READY_SELECTOR = 'table, script[type="application/ld+json"]';
const CATALOG_READY_SELECTOR = 'a[href*="list.szlcsc.com/catalog/"]';
export const CATALOG_URL = 'https://www.szlcsc.com/catalog.html';

export class EdgeEngine {
  constructor({ profileDir = '.lcsc-profile', headless = false, channel = process.env.LCSC_BROWSER_CHANNEL || '', executablePath = process.env.LCSC_BROWSER_PATH || '', logger = () => {} } = {}) {
    this.profileDir = profileDir;
    this.headless = Boolean(headless);
    this.channel = channel;
    this.executablePath = executablePath;
    this.logger = logger;
    this.context = null;
    this.page = null;
    this.name = 'edge';
  }

  async start() {
    const options = [];
    if (this.executablePath) options.push({ executablePath: this.executablePath });
    if (this.channel) options.push({ channel: this.channel });
    options.push({ channel: 'msedge' }, { channel: 'chrome' }, {});

    const launchOptions = {
      headless: this.headless,
      locale: 'zh-CN',
      viewport: { width: 1440, height: 960 },
      args: ['--window-size=1440,960', '--disable-popup-blocking'],
    };
    if (!this.headless) {
      // 有头模式：不要抢焦点也能工作；窗口位置交给系统默认
      launchOptions.args.push('--start-maximized');
    }

    let lastError = null;
    for (const opt of options) {
      try {
        this.context = await chromium.launchPersistentContext(this.profileDir, { ...launchOptions, ...opt });
        this.page = this.context.pages()[0] || (await this.context.newPage());
        this.page.setDefaultTimeout(30000);
        await this.warmUp();
        return;
      } catch (error) {
        lastError = error;
        this.context = null;
      }
    }
    throw new Error(
      `无法启动本机 Edge/Chrome（需要已安装 Microsoft Edge 或 Google Chrome，或设置 LCSC_BROWSER_PATH 指向浏览器可执行文件）。原因：${lastError?.message?.split('\n')[0] || '未知'}`,
    );
  }

  /** 先访问一次首页拿到会话 cookie/ft_rid，直接进搜索结果页时不容易被要求登录。 */
  async warmUp() {
    try {
      await this.page.goto('https://www.szlcsc.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await sleep(1500);
    } catch {
      /* 首页失败不阻塞；后续搜索会给出具体错误 */
    }
  }

  async ensureStarted() {
    if (!this.context || !this.page) await this.start();
  }

  async goto(url, { waitFor, settleMs = 600, timeout = 45000, readyTimeoutMs = 20000 } = {}) {
    await this.ensureStarted();
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    let state = 'skipped';
    if (waitFor) {
      state = 'timeout';
      const deadline = Date.now() + readyTimeoutMs;
      while (Date.now() < deadline) {
        if (/passport\.(jlc|szlcsc)\.com|\/login/i.test(this.page.url())) {
          state = 'login';
          break;
        }
        const count = await this.page.locator(waitFor).count().catch(() => 0);
        if (count > 0) {
          state = 'ready';
          break;
        }
        await sleep(200);
      }
    }
    if (settleMs > 0 && state !== 'login') await sleep(settleMs);
    return { state, url: this.page.url() };
  }

  loginError(currentUrl) {
    return new Error(
      `立创商城要求登录后才能访问该页（已跳转到 ${String(currentUrl).slice(0, 80)}…）。可在自动打开的浏览器窗口中登录一次（.lcsc-profile 会记住），或使用 --engine bsk 连接已登录的浏览器。`,
    );
  }

  async fetchSearch(url) {
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const { state, url: current } = await this.goto(url, { waitFor: SEARCH_ROW_SELECTOR, settleMs: 700 });
        if (state === 'login') throw this.loginError(current);
        let payload = await this.page.evaluate(extractSearchPage);
        if (payload.captcha) return normalizeSearchPayload(payload);
        if (!payload.rows?.length) {
          await sleep(1200);
          payload = await this.page.evaluate(extractSearchPage);
        }
        return normalizeSearchPayload(payload);
      } catch (error) {
        lastError = error;
        if (/要求登录/.test(error.message || '')) break;
        if (attempt < 2) await sleep(1200);
      }
    }
    throw lastError || new Error(`搜索页抓取失败 ${url}`);
  }

  async fetchCatalog() {
    const { state, url: current } = await this.goto(CATALOG_URL, { waitFor: CATALOG_READY_SELECTOR, settleMs: 500 });
    if (state === 'login') throw this.loginError(current);
    return this.page.evaluate(extractCatalogPage);
  }

  async fetchDetail(url) {
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const { state, url: current } = await this.goto(url, { waitFor: DETAIL_READY_SELECTOR, settleMs: 400 });
        if (state === 'login') throw this.loginError(current);
        // 价格/起订量/库存区是客户端后渲染的，等它出现再抽取
        await this.page
          .waitForFunction(() => /最新价格|最小起订量/.test(document.body?.innerText || ''), null, { timeout: 8000 })
          .catch(() => {});
        await sleep(500);
        const payload = await this.page.evaluate(extractDetailPage);
        return normalizeDetailPayload(payload);
      } catch (error) {
        lastError = error;
        if (/要求登录/.test(error.message || '')) break;
        if (attempt < 2) await sleep(1200);
      }
    }
    throw lastError || new Error(`详情页抓取失败 ${url}`);
  }

  async close() {
    try {
      await this.context?.close();
    } catch {
      /* ignore */
    }
    this.context = null;
    this.page = null;
  }
}
