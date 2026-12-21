// 浏览器之上的立创商城会话层：缓存、限速、按编号反查详情页。

import { searchUrl, isItemUrl, isLcscCode, cleanText } from './url.js';
import { findCategory } from './categories.js';
import { sleep } from '../util.js';

const CATALOG_URL = 'https://www.szlcsc.com/catalog.html';

export class LcscSession {
  constructor({ engine, cache = null, logger = () => {}, minDelayMs = 250 }) {
    this.engine = engine;
    this.cache = cache;
    this.logger = logger;
    this.minDelayMs = minDelayMs;
    this.lastRequestAt = 0;
  }

  async waitTurn() {
    const wait = this.lastRequestAt + this.minDelayMs - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  async searchPage(url) {
    const cached = this.cache?.get('search', url);
    if (cached) {
      this.logger(`  ↳ 搜索页（缓存） ${decodeURIComponent(url)}`);
      return cached;
    }
    this.logger(`  ↳ 搜索页 ${decodeURIComponent(url)}`);
    await this.waitTurn();
    const data = await this.engine.fetchSearch(url);
    if (!data.captcha) this.cache?.set('search', url, data);
    return data;
  }

  async detailPage(url) {
    const cached = this.cache?.get('detail', url);
    if (cached) {
      this.logger(`  ↳ 详情页（缓存） ${url}`);
      return cached;
    }
    this.logger(`  ↳ 详情页 ${url}`);
    await this.waitTurn();
    const data = await this.engine.fetchDetail(url);
    this.cache?.set('detail', url, data);
    return data;
  }

  /** 分类页（list.szlcsc.com/catalog/<id>.html）；遇到安全验证时返回 captcha:true。 */
  async categoryPage(url) {
    const cached = this.cache?.get('category', url);
    if (cached) return cached;
    this.logger(`  ↳ 分类页 ${url}`);
    await this.waitTurn();
    const data = await this.engine.fetchSearch(url);
    if (!data.captcha && data.rows?.length) this.cache?.set('category', url, data);
    return data;
  }

  /** 全部商品分类目录（www.szlcsc.com/catalog.html）。 */
  async catalogPage() {
    const cached = this.cache?.get('catalog', CATALOG_URL);
    if (cached) return cached;
    this.logger('  ↳ 分类目录 https://www.szlcsc.com/catalog.html');
    await this.waitTurn();
    const data = await this.engine.fetchCatalog();
    if (data?.categories?.length) this.cache?.set('catalog', CATALOG_URL, data);
    return data;
  }

  async resolveCategory(name) {
    const catalog = await this.catalogPage();
    return findCategory(catalog.categories, name);
  }

  async searchRows(query, pages = 1) {
    const rows = [];
    const trace = [];
    for (let page = 1; page <= Math.max(1, Math.min(5, pages)); page += 1) {
      const url = searchUrl(query, page);
      const data = await this.searchPage(url);
      trace.push({ page, url, rows: data.rows.length, totalText: data.totalText, title: data.title });
      rows.push(...data.rows);
      if (data.rows.length < 30) break;
    }
    return { rows, trace };
  }

  async searchByCode(code) {
    const upper = cleanText(code).toUpperCase();
    const data = await this.searchPage(searchUrl(upper));
    if (data.captcha) throw new Error('立创商城要求安全验证，请在浏览器中完成验证后继续');
    return data.rows.find((row) => row.code === upper) || null;
  }

  /** 接受 C 编号或 item.szlcsc.com 详情链接，返回合并后的详情数据。 */
  async resolveDetail(target) {
    const input = cleanText(target);
    if (isItemUrl(input)) return this.detailPage(input);
    if (!isLcscCode(input)) throw new Error(`无法识别的物料：${target}（需要 C 编号或 item.szlcsc.com 商品链接）`);
    const upper = input.toUpperCase();
    const row = await this.searchByCode(upper);
    if (!row) throw new Error(`立创商城未搜到编号 ${upper}`);
    if (!row.url) throw new Error(`编号 ${upper} 的搜索结果里没有详情页链接`);
    const detail = await this.detailPage(row.url);
    return {
      ...detail,
      code: detail.code || row.code,
      model: detail.model || row.model,
      brand: detail.brand || row.brand,
      packageName: detail.packageName || row.packageName,
      category: detail.category || row.category,
      description: detail.description || row.description,
      prices: detail.prices.length ? detail.prices : row.prices,
      moq: detail.moq ?? row.moq,
      stock: detail.stock != null ? detail.stock : row.stock,
      stockText: detail.stockText || row.stockText,
      packText: detail.packText || row.packText,
      datasheet: detail.datasheet || row.datasheet,
      tags: [...new Set([...(row.tags || []), ...(detail.tags || [])])],
      specs: { ...row.specs, ...detail.specs },
    };
  }
}
