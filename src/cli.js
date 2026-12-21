#!/usr/bin/env node
// LCSC 找料 Agent 命令行入口。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { createEngine, bskStatus } from './browser/index.js';
import { FileCache } from './lcsc/cache.js';
import { LcscSession } from './lcsc/session.js';
import { searchUrl } from './lcsc/url.js';
import { filterCategories } from './lcsc/categories.js';
import { downloadDatasheet } from './lcsc/datasheet.js';
import { normalizeProject, findParts } from './agent/finder.js';
import { writeOutputs } from './report.js';
import { importPartsToKicad, resolveBridgeDir } from './kicad.js';
import { formatPrice, truncate } from './util.js';

const BOOLEAN_FLAGS = new Set([
  'json',
  'help',
  'h',
  'no-verify',
  'no-datasheet',
  'no-cache',
  'headless',
  'silent',
  'version',
]);

const USAGE = `LCSC 找料 Agent — 操作浏览器从立创商城为项目找料

用法：node src/cli.js <command> [options]

命令：
  find <project.json>            按项目需求找料：分类/搜索 → 约束筛选 → 详情核验 → 数据手册核验 → 报告
      --out <dir>                输出目录（默认 <project.json 所在目录>/.lcsc-tmp）
      --items <id1,id2>          只处理指定需求项
      --limit <n>                每项最多保留的候选数（含选用，默认 3）
      --engine <auto|edge|bsk>   浏览器引擎：auto=bsk 已连接则用 bsk，否则本机 Edge/Chrome
      --no-verify                不打开商品详情页核验（仅用搜索卡片）
      --no-datasheet             不下载/不核验数据手册
      --no-cache                 忽略页面缓存
      --silent                   静默模式：无头启动自带 Edge，不弹出浏览器窗口
      --headless                 --silent 的别名（兼容旧参数）
      --profile <dir>            自带浏览器的持久化 profile 目录（默认 .lcsc-profile，可保留登录态）
      --kicad <projectDir>       选中后把料号导入 KiCad 工程（复用 lcsc-browser-bridge-repo）
      --bridge <dir>             指定 lcsc-browser-bridge-repo 目录（默认 ../lcsc-browser-bridge-repo 或 LCSC_BRIDGE_DIR）
      --json                     结束打印机器可读摘要

  search <query>                 在立创商城搜索并打印结果（人工/Agent 查证用）
      --page <n> --limit <n> --json

  detail <C编号|商品URL>          打开商品详情页，打印参数/价格/库存/数据手册
      --pdf <dir>                同时下载数据手册 PDF 到该目录
      --json

  categories [keyword]           列出立创商城商品分类（分类目录来自 www.szlcsc.com/catalog.html）
      --json

  doctor                         检查运行环境（Node、浏览器、bsk、bridge）

  login-check                    检测本机查价 profile 的立创登录态（无头读取 cookie，不弹窗）
      --profile <dir>            查价浏览器 profile（默认 .lcsc-profile）
      --json

  login-open                     打开可见 Edge/Chrome 登录窗口（使用查价 profile，关闭窗口后退出）
      --profile <dir>            查价浏览器 profile（默认 .lcsc-profile）

环境变量：
  LCSC_BROWSER_PATH     自带浏览器（Edge/Chrome）可执行文件路径
  LCSC_BROWSER_CHANNEL  Playwright channel（默认 msedge，可试 chrome）
  BSK_BIN               bsk CLI 路径（默认 PATH 中的 bsk）
  LCSC_BRIDGE_DIR       lcsc-browser-bridge-repo 目录
  LCSC_PYTHON           运行 bridge_server.py 的 Python（默认 python）
`;

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1);
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        opts[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        opts[key] = next;
        i += 1;
      } else {
        opts[key] = true;
      }
    } else {
      opts._.push(arg);
    }
  }
  return opts;
}

function slugify(text) {
  const slug = String(text || '')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'project';
}

async function withSession(opts, fn) {
  const logger = (msg) => console.log(msg);
  const engine = await createEngine({
    engine: opts.engine || 'auto',
    headless: Boolean(opts.headless || opts.silent),
    profileDir: path.resolve(opts.profile || '.lcsc-profile'),
    logger,
  });
  const cache = new FileCache({ dir: path.resolve(opts['cache-dir'] || '.lcsc-cache'), enabled: !opts['no-cache'] });
  const session = new LcscSession({ engine, cache, logger });
  try {
    return await fn({ session, engine, logger, cache });
  } finally {
    await engine.close();
  }
}

async function commandFind(opts) {
  const projectArg = opts._[0];
  if (!projectArg) throw new Error('用法：node src/cli.js find <project.json> [options]');
  const projectPath = path.resolve(projectArg);
  const raw = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
  const project = normalizeProject(raw);
  if (opts.limit != null) {
    const n = Math.max(1, parseInt(opts.limit, 10) || 1);
    for (const item of project.items) item.max_results = n;
  }
  if (opts['no-verify']) {
    for (const item of project.items) item.verify = false;
  }
  const only = opts.items ? String(opts.items).split(',').map((s) => s.trim()).filter(Boolean) : null;
  // 默认把全部运行产物集中到项目目录下的临时目录，避免散落在仓库 results/ 与项目根目录。
  const projectDir = path.dirname(projectPath);
  const outDir = path.resolve(opts.out || path.join(projectDir, '.lcsc-tmp'));
  const cacheDir = path.resolve(opts['cache-dir'] || '.lcsc-cache');
  const logger = (msg) => console.log(msg);
  const engine = await createEngine({
    engine: opts.engine || 'auto',
    headless: Boolean(opts.headless || opts.silent),
    profileDir: path.resolve(opts.profile || '.lcsc-profile'),
    logger,
  });
  logger(
    `浏览器引擎：${
      engine.name === 'bsk'
        ? 'bsk（用户已登录浏览器）'
        : `本机 Edge/Chrome（${engine.headless ? '静默无头' : '可见'} · Playwright）`
    }`,
  );
  const cache = new FileCache({ dir: cacheDir, enabled: !opts['no-cache'] });
  const session = new LcscSession({ engine, cache, logger });
  try {
    const result = await findParts(project, {
      session,
      logger,
      only,
      engineName: engine.name,
      outDir,
      cacheDir,
      datasheetEnabled: !opts['no-datasheet'],
    });
    const paths = writeOutputs(result, outDir);
    console.log(`\n完成：命中 ${result.totals.matched}/${result.totals.itemCount} 项，合计估算 ${formatPrice(result.totals.totalSubtotal)}`);
    console.log(`报告：${paths.reportPath}`);
    console.log(`BOM：${paths.bomPath}`);
    console.log(`数据：${paths.jsonPath}`);
    if (result.items.some((i) => i.selected?.datasheetInfo?.ok)) {
      console.log(`数据手册：${path.join(outDir, 'datasheets')}`);
    }

    if (opts.kicad && typeof opts.kicad === 'string') {
      const codes = result.items.map((i) => i.selected?.code).filter(Boolean);
      if (!codes.length) {
        console.log('\nKiCad 导入：没有选中的料号，跳过');
      } else {
        console.log(`\n导入 KiCad 工程 ${path.resolve(opts.kicad)}：${codes.join(', ')}`);
        const imported = await importPartsToKicad({ bridgeDir: opts.bridge, kicadProject: opts.kicad, codes, logger });
        if (!imported.ok) console.log(`KiCad 导入未全部成功：${imported.error || imported.results.filter((r) => !r.ok).map((r) => r.code).join(', ')}`);
        result.kicad = imported;
        fs.writeFileSync(paths.jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            project: result.project,
            engine: result.engine,
            totals: result.totals,
            outputs: paths,
            items: result.items.map((item) => ({
              id: item.id,
              status: item.status,
              code: item.selected?.code || null,
              model: item.selected?.model || null,
              unitPrice: item.selected?.unitPrice ?? null,
              subtotal: item.selected?.subtotal ?? null,
              datasheet: item.selected?.datasheetInfo?.relativePath || null,
            })),
          },
          null,
          2,
        ),
      );
    }
  } finally {
    await engine.close();
  }
}

async function commandSearch(opts) {
  const query = opts._.join(' ').trim();
  if (!query) throw new Error('用法：node src/cli.js search <query> [--page n] [--limit n]');
  await withSession(opts, async ({ session }) => {
    const page = Math.max(1, parseInt(opts.page, 10) || 1);
    const url = searchUrl(query, page);
    const data = await session.searchPage(url);
    const limit = Math.max(1, parseInt(opts.limit, 10) || 10);
    if (opts.json) {
      console.log(JSON.stringify({ query, url, totalText: data.totalText, captcha: data.captcha, rows: data.rows.slice(0, limit) }, null, 2));
      return;
    }
    if (data.captcha) {
      console.log('触发立创商城安全验证，请改用 --engine bsk 在已登录浏览器中操作，或稍后重试。');
      return;
    }
    console.log(`搜索「${query}」：${data.totalText || '结果数未知'}（第 ${page} 页，抓到 ${data.rows.length} 条）`);
    data.rows.slice(0, limit).forEach((row, idx) => {
      console.log(`\n[${idx + 1}] ${row.code}  ${row.model}  ｜ ${row.brand} ｜ ${row.packageName} ｜ ${row.category}`);
      console.log(
        `    价格：${row.prices.slice(0, 4).map((p) => `${p.minQty}+ ${formatPrice(p.price)}`).join(' / ') || '—'} ｜ 库存 ${row.stockText || '—'}${
          row.moq ? ` ｜ 起订 ${row.moq}` : ''
        } ｜ 标签 ${row.tags.join('、') || '—'}`,
      );
      console.log(`    参数：${Object.entries(row.specs).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' | ') || '—'}`);
      console.log(`    链接：${row.url}`);
    });
  });
}

async function commandDetail(opts) {
  const target = opts._[0];
  if (!target) throw new Error('用法：node src/cli.js detail <C编号|商品URL> [--pdf dir] [--json]');
  await withSession(opts, async ({ session }) => {
    const detail = await session.resolveDetail(target);
    if (opts.pdf && typeof opts.pdf === 'string') {
      const dl = await downloadDatasheet(detail, { dir: path.resolve(opts.pdf), cacheDir: path.resolve('.lcsc-cache', 'datasheets') });
      detail.datasheetDownload = dl.ok ? { file: dl.path, bytes: dl.bytes } : { error: dl.error };
    }
    if (opts.json) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    console.log(`${detail.code}  ${detail.model}`);
    console.log(`品牌：${detail.brand || '—'} ｜ 封装：${detail.packageName || '—'} ｜ 类目：${detail.category || '—'}`);
    console.log(`库存：${detail.stockText || detail.stock || '—'} ｜ 起订量：${detail.moq ?? '—'} ｜ 包装：${detail.packText || '—'}`);
    console.log(`标签：${detail.tags.join('、') || '—'}`);
    console.log(`描述：${truncate(detail.description, 200) || '—'}`);
    console.log(`价格：${detail.prices.map((p) => `${p.minQty}+ ${formatPrice(p.price)}`).join(' / ') || '—'}`);
    console.log(`数据手册：${detail.datasheet || '（未提供链接）'}`);
    console.log(`链接：${detail.url}`);
    if (detail.datasheetDownload) console.log(`数据手册下载：${detail.datasheetDownload.file || detail.datasheetDownload.error}`);
    if (Object.keys(detail.specs || {}).length) {
      console.log('参数：');
      for (const [k, v] of Object.entries(detail.specs)) console.log(`  ${k}：${v}`);
    }
  });
}

async function commandCategories(opts) {
  const keyword = opts._.join(' ').trim();
  await withSession(opts, async ({ session }) => {
    const catalog = await session.catalogPage();
    const list = filterCategories(catalog.categories, keyword);
    if (opts.json) {
      console.log(JSON.stringify({ keyword, total: catalog.categories.length, matched: list.length, categories: list }, null, 2));
      return;
    }
    console.log(`分类目录共 ${catalog.categories.length} 个${keyword ? `，匹配「${keyword}」${list.length} 个` : ''}：`);
    for (const c of list.slice(0, 300)) {
      console.log(`  ${String(c.id).padStart(6, ' ')}  ${c.name}${c.count != null ? `（${c.count}）` : ''}  ${c.url}`);
    }
  });
}

async function launchProfileContext(profileDir, { headless = true } = {}) {
  const candidates = [];
  if (process.env.LCSC_BROWSER_PATH) candidates.push({ executablePath: process.env.LCSC_BROWSER_PATH });
  if (process.env.LCSC_BROWSER_CHANNEL) candidates.push({ channel: process.env.LCSC_BROWSER_CHANNEL });
  candidates.push({ channel: 'msedge' }, { channel: 'chrome' }, {});
  const errors = [];
  let lastError = null;
  for (const candidate of candidates) {
    try {
      const context = await chromium.launchPersistentContext(profileDir, {
        headless,
        locale: 'zh-CN',
        viewport: { width: 1440, height: 960 },
        ...(headless
          ? {}
          : { args: ['--window-size=1440,960', '--start-maximized', '--disable-popup-blocking'] }),
        ...candidate,
      });
      return context;
    } catch (error) {
      lastError = error;
      errors.push(String(error?.message || error).split('\n')[0]);
    }
  }
  const lockError = errors.find((message) =>
    /ProcessSingleton|SingletonLock|already in use|user data directory|user data dir|profile.*(in use|lock)/i.test(message),
  );
  const reason = lockError
    ? '查价浏览器配置正在使用中（请关闭已打开的登录/查价窗口后重试）'
    : errors[0] || String(lastError?.message || lastError || '未知').split('\n')[0];
  throw new Error(
    `无法启动本机 Edge/Chrome（需要已安装 Microsoft Edge 或 Google Chrome，或设置 LCSC_BROWSER_PATH）。原因：${reason}`,
  );
}

async function commandLoginCheck(opts) {
  const profileDir = path.resolve(opts.profile || '.lcsc-profile');
  const profileExists = fs.existsSync(profileDir);
  const emit = (payload) => {
    console.log(JSON.stringify(payload));
  };
  if (!profileExists) {
    emit({
      ok: true,
      loggedIn: false,
      profileExists: false,
      profileDir,
      detail: '尚未创建查价浏览器 profile；请打开登录窗口登录一次',
    });
    return 0;
  }
  let context = null;
  try {
    context = await launchProfileContext(profileDir, { headless: true });
    const cookies = await context.cookies([
      'https://www.szlcsc.com',
      'https://member.szlcsc.com',
      'https://passport.szlcsc.com',
    ]);
    const loggedIn = cookies.some((c) => c.name === 'customer_info' && String(c.value || '').trim().length > 0);
    emit({
      ok: true,
      loggedIn,
      profileExists: true,
      profileDir,
      detail: loggedIn ? '已检测到立创登录态' : '未检测到立创登录态',
    });
  } catch (error) {
    emit({
      ok: false,
      loggedIn: false,
      profileExists: true,
      profileDir,
      error: String(error?.message || error).split('\n')[0],
    });
  } finally {
    await context?.close().catch(() => {});
  }
  return 0;
}

async function commandLoginOpen(opts) {
  const profileDir = path.resolve(opts.profile || '.lcsc-profile');
  const context = await launchProfileContext(profileDir, { headless: false });
  const page = context.pages()[0] || (await context.newPage());
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  context.on('close', () => resolveClosed?.());
  console.log(JSON.stringify({ ok: true, opened: true, profileDir }));
  try {
    await page.goto(opts.url || 'https://www.szlcsc.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch {
    // 页面加载失败也保留窗口，用户可手动刷新/跳转登录
  }
  if (context.pages().length > 0) await closed;
  await context.close().catch(() => {});
  return 0;
}

async function commandDoctor() {
  const line = (ok, label, detail = '') => console.log(`${ok ? '✓' : '✗'} ${label}${detail ? `：${detail}` : ''}`);
  line(true, 'Node', process.version);
  try {
    const pw = await import('playwright-core');
    line(true, 'playwright-core', pw.chromium ? '可用' : '已安装');
  } catch (error) {
    line(false, 'playwright-core', `未安装（npm install）：${error.message}`);
  }
  const browserCandidates = [
    process.env.LCSC_BROWSER_PATH,
    process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : '',
    process.platform === 'win32' ? 'C:/Program Files/Microsoft/Edge/Application/msedge.exe' : '',
    process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '',
    process.platform === 'win32' ? 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe' : '',
  ].filter(Boolean);
  const foundBrowser = browserCandidates.find((p) => fs.existsSync(p));
  line(Boolean(foundBrowser), '本机浏览器（Edge/Chrome）', foundBrowser || '未在默认路径找到；用 LCSC_BROWSER_PATH 指定');
  const bsk = await bskStatus();
  line(bsk.connected, 'bsk 浏览器扩展连接', bsk.connected ? `${bsk.browsers.length} 个浏览器已连接` : bsk.error || '未连接（auto 引擎将改用本机 Edge/Chrome）');
  const bridge = resolveBridgeDir();
  line(Boolean(bridge), 'lcsc-browser-bridge-repo（可选 KiCad 导入）', bridge || '未找到；用 --bridge 或 LCSC_BRIDGE_DIR 指定');
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const command = opts._[0];
  if (opts.version) {
    console.log('lcsc-part-finder 0.1.0');
    return 0;
  }
  if (!command || opts.help || opts.h || command === 'help') {
    console.log(USAGE);
    return 0;
  }
  const rest = { ...opts, _: opts._.slice(1) };
  switch (command) {
    case 'find':
      await commandFind(rest);
      return 0;
    case 'search':
      await commandSearch(rest);
      return 0;
    case 'detail':
      await commandDetail(rest);
      return 0;
    case 'categories':
      await commandCategories(rest);
      return 0;
    case 'doctor':
      await commandDoctor(rest);
      return 0;
    case 'login-check':
      return await commandLoginCheck(rest);
    case 'login-open':
      return await commandLoginOpen(rest);
    default:
      console.error(`未知命令：${command}\n`);
      console.log(USAGE);
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`\n出错了：${error?.message || error}`);
      if (process.env.LCSC_DEBUG) console.error(error?.stack || '');
      process.exitCode = 1;
    },
  );
}
