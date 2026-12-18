// 在浏览器页面里执行的纯函数（不引用模块作用域，Playwright / bsk evaluate 都会序列化后执行）。
// 搜索页 DOM：section[data-spm="zy"] 是每张结果卡片；详情页由表格 + JSON-LD + 价格区块组成。

export function extractSearchPage() {
  const clean = (s) =>
    (s || '')
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const addTags = (raw, set) => {
    const t = (raw || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');
    if (!t || t.length > 24) return;
    if (/rohs/i.test(t) && t.length <= 12) set.add('RoHS');
    if (t.includes('基础库')) set.add('基础库');
    else if (t.includes('扩展库')) set.add('扩展库');
    if (t.includes('SMT补贴')) set.add('SMT补贴');
    if (t.includes('私有库')) set.add('私有库');
    if (t === '爆款' || t === '立推') set.add(t);
    if (t === '数据手册') set.add('数据手册');
    if (t === 'PCB免费打样') set.add('PCB免费打样');
    const stock = t.match(/^嘉立创库存[\d.,]+(?:kk|k|m|w|万|亿)?\+?$/i);
    if (stock) set.add(stock[0]);
    if (/运费券$/.test(t) && t.length <= 8) set.add('运费券');
    if (/^下单最高享/.test(t)) set.add('下单最高享折扣');
  };

  const rows = [];
  for (const row of document.querySelectorAll('section[data-spm="zy"]')) {
    let code = '';
    let url = '';
    for (const node of row.querySelectorAll('[data-custom-data]')) {
      try {
        const data = JSON.parse(node.getAttribute('data-custom-data') || '{}');
        if (data && typeof data.productCode === 'string' && /^C\d+$/i.test(data.productCode.trim())) {
          code = data.productCode.trim().toUpperCase();
          break;
        }
      } catch {
        /* ignore malformed attribute */
      }
    }
    for (const a of row.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/item\.szlcsc\.com\/\d+\.html/.test(href)) {
        url = href.split('?')[0];
        break;
      }
    }
    if (!code) {
      const m = row.innerHTML.match(/lcsc\/detail\/(C\d+)\.html/i);
      if (m) code = m[1].toUpperCase();
    }
    if (!code && !url) continue;

    // 型号/品牌/封装/类目/编号/参数都放在 dl 里；型号那张 dl 的 dt 为空
    let model = '';
    let brand = '';
    let packageName = '';
    let category = '';
    let stockText = '';
    const specs = {};
    for (const dl of row.querySelectorAll('dl')) {
      const k = clean(dl.querySelector('dt')?.textContent);
      const v = clean(dl.querySelector('dd')?.textContent);
      if (!k) {
        if (!model && v) model = v;
      } else if (k === '编号') {
        if (!code && /^C\d+$/i.test(v)) code = v.toUpperCase();
      } else if (k === '品牌') {
        brand = v;
      } else if (k === '封装') {
        packageName = v;
      } else if (k === '类目') {
        category = v;
      } else if (k === '现货') {
        stockText = v;
      } else if (v) {
        specs[k] = v;
      }
    }

    let description = '';
    for (const p of row.querySelectorAll('p')) {
      const t = clean(p.innerText || p.textContent);
      if (t.startsWith('描述')) {
        description = clean(t.replace(/^描述[:：]?/, ''));
        break;
      }
    }

    // 结果卡片里的第一组价格梯度（li 文本形如 "1+￥8.85"）
    let prices = [];
    for (const ul of row.querySelectorAll('ul')) {
      const list = [];
      for (const li of ul.querySelectorAll('li')) {
        const m = clean(li.textContent).match(/^(\d+)\+\s*[￥¥]\s*([\d.]+)/);
        if (m) list.push({ minQty: parseInt(m[1], 10), price: parseFloat(m[2]) });
      }
      if (list.length) {
        prices = list;
        break;
      }
    }

    const tags = new Set();
    for (const el of row.querySelectorAll('p, a[title], span, div, button')) {
      if (el.children.length > 0) continue;
      addTags(el.innerText || el.textContent, tags);
    }

    let packText = '';
    for (const p of row.querySelectorAll('p')) {
      const t = clean(p.textContent);
      if (/^\d+个\/\S+/.test(t) || /^(托盘|编带|管装|袋装|散装)$/.test(t)) {
        packText = t;
        break;
      }
    }

    rows.push({
      code,
      model,
      url,
      brand,
      packageName,
      category,
      specs,
      description,
      prices,
      stockText,
      packText,
      tags: Array.from(tags),
      source: 'search',
    });
  }

  const bodyText = document.body.innerText || '';
  const totalMatch = bodyText.match(/自营结果数\s*([\d,]+\+?)/);
  // 正常页面的脚本/模板里也可能出现“安全验证”等字样，只在没有任何结果卡片且页面出现验证文案/脚本时判定为验证码页
  const captcha =
    rows.length === 0 &&
    (/安全验证|拖动下方滑块/.test(bodyText) ||
      Boolean(document.querySelector('script[src*="captcha.qq.com"], script[src*="TCaptcha"]')));
  return {
    url: location.href.split('?')[0],
    title: document.title,
    totalText: totalMatch ? totalMatch[0].replace(/\s+/g, '') : '',
    captcha,
    rows,
  };
}

export function extractCatalogPage() {
  const clean = (s) => (s || '').replace(/[\u200b\u200c\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const byId = new Map();
  for (const a of document.querySelectorAll('a[href*="list.szlcsc.com/catalog/"]')) {
    const href = a.getAttribute('href') || '';
    const m = href.match(/catalog\/(\d+)\.html/);
    if (!m) continue;
    const raw = clean(a.textContent);
    if (!raw) continue;
    const countMatch = raw.match(/[（(]([\d,]+)[）)]\s*$/);
    const name = raw.replace(/[（(][\d,]+[）)]\s*$/, '').trim();
    if (!name) continue;
    const id = m[1];
    const entry = {
      id,
      name,
      count: countMatch ? parseInt(countMatch[1].replace(/,/g, ''), 10) : null,
      url: `https://list.szlcsc.com/catalog/${id}.html`,
    };
    if (!byId.has(id)) byId.set(id, entry);
  }
  return {
    url: 'https://www.szlcsc.com/catalog.html',
    title: document.title,
    categories: Array.from(byId.values()),
  };
}

export function extractDetailPage() {
  const clean = (s) =>
    (s || '')
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const compact = (s) => (s || '').replace(/[\s\u200b\u200c\u200d\ufeff]+/g, '');

  const out = {
    url: location.href.split('?')[0],
    title: document.title,
    code: '',
    model: '',
    brand: '',
    packageName: '',
    category: '',
    description: '',
    specs: {},
    prices: [],
    stock: null,
    stockText: '',
    moq: null,
    packText: '',
    tags: [],
    datasheet: '',
    ldPrice: null,
    availability: '',
    source: 'detail',
  };

  // 1) JSON-LD Product：sku / mpn / brand / category / datasheet / inventoryLevel
  let ld = null;
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const j = JSON.parse(s.textContent || '');
      const nodes = Array.isArray(j) ? j : j['@graph'] || [j];
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue;
        const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
        if (types.includes('Product')) ld = n;
      }
    } catch {
      /* ignore broken JSON-LD */
    }
  }
  if (ld) {
    if (typeof ld.sku === 'string') out.code = clean(ld.sku).toUpperCase();
    if (typeof ld.mpn === 'string') out.model = clean(ld.mpn);
    if (ld.brand && typeof ld.brand.name === 'string') out.brand = clean(ld.brand.name);
    else if (ld.manufacturer && typeof ld.manufacturer.name === 'string') out.brand = clean(ld.manufacturer.name);
    if (typeof ld.category === 'string') out.category = clean(ld.category);
    if (ld.subjectOf && typeof ld.subjectOf.url === 'string') out.datasheet = ld.subjectOf.url;
    if (ld.offers && typeof ld.offers === 'object') {
      if (typeof ld.offers.price === 'number') out.ldPrice = ld.offers.price;
      if (typeof ld.offers.availability === 'string') out.availability = ld.offers.availability;
      const inv = ld.offers.inventoryLevel;
      const v = inv && typeof inv === 'object' ? inv.value : inv;
      if (typeof v === 'number' && Number.isFinite(v)) out.stock = v;
      else if (typeof v === 'string' && /^\d+$/.test(v.trim())) out.stock = parseInt(v, 10);
    }
  }

  // 2) 商品参数表（属性 / 参数值）
  for (const table of document.querySelectorAll('table')) {
    const header = compact((table.innerText || '').slice(0, 200));
    if (!header.includes('属性') || !header.includes('参数值')) continue;
    for (const tr of table.querySelectorAll('tbody tr')) {
      const cells = Array.from(tr.querySelectorAll('td'))
        .map((td) => clean(td.textContent))
        .filter(Boolean);
      if (cells.length < 2) continue;
      const k = cells[0];
      const v = cells[1];
      if (!k || k === '属性') continue;
      if (k === '商品目录') {
        if (!out.category) out.category = v;
      } else {
        out.specs[k] = v;
      }
    }
  }

  // 3) 详情页标签块：品牌名称 / 商品型号 / 商品编号 / 商品封装 / 包装方式
  const bodyText = document.body.innerText || '';
  const lines = bodyText.split(/\n+/).map(clean).filter(Boolean);
  const after = (label) => {
    const exact = lines.indexOf(label);
    if (exact >= 0 && exact + 1 < lines.length) return lines[exact + 1];
    for (const line of lines) {
      if (line.startsWith(label) && line.length > label.length) {
        return clean(line.slice(label.length)).replace(/^[:：]\s*/, '');
      }
    }
    return '';
  };
  if (!out.model) out.model = after('商品型号');
  if (!out.brand) out.brand = after('品牌名称');
  if (!out.code) {
    const m = after('商品编号').toUpperCase().match(/^C\d+/);
    if (m) out.code = m[0];
  }
  out.packageName = after('商品封装').replace(/\s+/g, '');
  if (!out.description) {
    for (const dl of document.querySelectorAll('dl')) {
      const k = clean(dl.querySelector('dt')?.textContent);
      if (k === '描述') {
        const v = clean(dl.querySelector('dd')?.textContent);
        if (v) {
          out.description = v;
          break;
        }
      }
    }
  }

  // 4) 库存、起订量、包装
  const stockM = bodyText.match(/现货[：:]\s*([\d,]+)/);
  if (stockM) {
    out.stockText = stockM[1];
    if (out.stock == null) {
      const n = parseInt(stockM[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n)) out.stock = n;
    }
  }
  const moqM = bodyText.match(/最小起订量\s*([\d,]+)\s*个/);
  if (moqM) out.moq = parseInt(moqM[1].replace(/,/g, ''), 10);
  const packM = bodyText.match(/(\d+个\/[^\s，,）)]+)/);
  if (packM) out.packText = packM[1];

  // 5) 最新价格表：找到含“最新价格”的最小容器，再取其中“10+ ￥0.33934 [￥0.3572]”这样的行
  const pricePattern = /^\d+\+[￥¥][\d.]+/;
  let scope = null;
  let scopeLen = Infinity;
  for (const el of document.querySelectorAll('section, div')) {
    const t = compact(el.innerText);
    if (!t || t.length >= scopeLen) continue;
    if (t.includes('最新价格') && /\d+\+[￥¥]/.test(t)) {
      scope = el;
      scopeLen = t.length;
    }
  }
  if (!scope) scope = document.body;
  const rowEls = Array.from(scope.querySelectorAll('div, li, tr')).filter((el) => {
    const t = compact(el.innerText);
    return pricePattern.test(t) && el.children.length > 0;
  });
  const deepest = rowEls.filter(
    (el) => !Array.from(el.querySelectorAll('div, li, tr')).some((ch) => pricePattern.test(compact(ch.innerText)) && ch.children.length > 0),
  );
  for (const el of deepest) {
    const t = compact(el.innerText);
    const m = t.match(/^(\d+)\+[￥¥]([\d.]+)(?:[￥¥]([\d.]+))?/);
    if (!m) continue;
    const tier = { minQty: parseInt(m[1], 10), price: parseFloat(m[2]) };
    if (m[3] && parseFloat(m[3]) > tier.price) tier.originalPrice = parseFloat(m[3]);
    out.prices.push(tier);
  }
  out.prices.sort((a, b) => a.minQty - b.minQty);
  if (out.moq == null && out.prices.length) out.moq = out.prices[0].minQty;

  // 6) 标签（基础库/扩展库/RoHS/SMT补贴...）
  const tagSet = new Set();
  const addTags = (raw) => {
    const t = compact(raw);
    if (!t || t.length > 24) return;
    if (/rohs/i.test(t) && t.length <= 12) tagSet.add('RoHS');
    if (t.includes('基础库')) tagSet.add('基础库');
    else if (t.includes('扩展库')) tagSet.add('扩展库');
    if (t.includes('SMT补贴')) tagSet.add('SMT补贴');
    if (t.includes('私有库')) tagSet.add('私有库');
    if (t === '数据手册') tagSet.add('数据手册');
  };
  for (const el of document.querySelectorAll('span, a, p, div, button')) {
    if (el.children.length > 0) continue;
    addTags(el.innerText || el.textContent);
  }
  out.tags = Array.from(tagSet);

  // 7) 数据手册兜底
  if (!out.datasheet) {
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/\.pdf(\?|$)/i.test(href) && /szlcsc|lcsc/i.test(href)) {
        out.datasheet = href;
        break;
      }
    }
  }
  return out;
}
