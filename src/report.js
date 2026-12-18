// 把找料结果输出为 Markdown 报告、BOM CSV 与 result.json。

import fs from 'node:fs';
import path from 'node:path';
import { cleanText } from './lcsc/url.js';
import { formatPrice, truncate } from './util.js';

const FLOW_LABELS = {
  'category-page': '分类页浏览',
  'category-keyword': '分类+关键词搜索',
  'category-keyword-fallback': '分类名搜索（分类页被安全验证拦截时的回退）',
  keyword: '关键词搜索',
};

const STATUS_LABELS = {
  selected: '已选用（详情已核验）',
  selected_unverified: '已选用（未核验详情）',
  no_match: '未匹配',
  verification_failed: '详情/数据手册核验未通过',
  login_required: '需要登录立创商城',
  error: '抓取出错',
};

function cell(value) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
  return text || '—';
}

function stockLabel(c) {
  if (!c) return '—';
  return c.stockText || (c.stock != null ? String(c.stock) : '—');
}

function libraryLabel(c) {
  const tags = c?.tags || [];
  if (tags.includes('基础库')) return '基础库';
  if (tags.includes('扩展库')) return '扩展库';
  return '—';
}

function datasheetSummary(c) {
  const d = c?.datasheetInfo;
  if (!d) return '—';
  if (!d.ok) return '不可用';
  return `命中 ${d.foundCount}/${d.totalChecks}${d.scanned ? '（扫描件）' : ''}`;
}

function flowLabel(flow) {
  return FLOW_LABELS[flow] || flow || '—';
}

function mdLink(text, url) {
  return url ? `[${text}](${url})` : text;
}

function renderDatasheet(c, indent = '  ') {
  const d = c?.datasheetInfo;
  if (!d) return [];
  const lines = [];
  if (!d.ok) {
    lines.push(`${indent}- 数据手册：⚠️ 不可用（${cell(d.error)}）${d.url ? ` · ${mdLink('链接', d.url)}` : ''}`);
    return lines;
  }
  lines.push(
    `${indent}- 数据手册：\`${d.relativePath}\`（${d.totalPages} 页，命中 ${d.foundCount}/${d.totalChecks} 项）${
      d.scanned ? ' ⚠️ 文本层为空，疑似扫描件，需人工查阅' : ''
    }${d.url ? ` · ${mdLink('原始 PDF', d.url)}` : ''}`,
  );
  for (const chk of d.checks || []) {
    const icon = chk.found ? '✅' : chk.required ? '❌ 必检' : '⚠️';
    let line = `${indent}  - ${icon} ${cell(chk.label)}`;
    if (chk.found && chk.snippets?.length) {
      const s = chk.snippets[0];
      line += ` — 第 ${s.page} 页：“${truncate(cleanText(s.text), 140)}”`;
    } else {
      line += ' — 未在 PDF 文本中检出，请人工核对';
    }
    lines.push(line);
  }
  return lines;
}

function renderChecks(checks, indent = '  ') {
  if (!checks || !checks.length) return [];
  const lines = [`${indent}- 约束核验：`, `${indent}  | 约束 | 要求 | 实际 | 结果 |`, `${indent}  |---|---|---|---|`];
  for (const c of checks) {
    const mark = c.status === 'pass' ? '✅' : c.status === 'unknown' ? '❓' : '❌';
    lines.push(`${indent}  | ${cell(c.label)} | ${cell(c.expected)} | ${cell(c.actual)} | ${mark} ${cell(c.reason)} |`);
  }
  return lines;
}

function renderPrepare(c, indent = '  ') {
  const d = c?.datasheetInfo;
  const lines = [];
  lines.push(
    `${indent}- 单价 ${formatPrice(c.unitPrice)} × ${c.pricing.orderQty} = ${formatPrice(c.subtotal)}${
      c.moq ? `（起订量 ${c.moq}${c.packText ? `，${c.packText}` : ''}）` : ''
    }；库存 ${cell(stockLabel(c))}；库别 ${libraryLabel(c)}；标签 ${cell((c.tags || []).join('、'))}`,
  );
  lines.push(
    `${indent}- 链接：${mdLink('商品页', c.url)}${c.datasheet ? ` · ${mdLink('数据手册', c.datasheet)}` : ''}${
      c.verified ? '' : ' · ⚠️ 未核验详情页'
    }`,
  );
  if (c.reasons?.length) lines.push(`${indent}- 评分 ${c.score}：${cell(c.reasons.join('；'))}`);
  lines.push(...renderChecks(c.checks, indent));
  lines.push(...renderDatasheet(c, indent));
  return lines;
}

export function buildReport(result) {
  const lines = [];
  const totals = result.totals || {};
  lines.push(`# 立创商城找料报告 · ${result.project}`);
  lines.push('');
  lines.push(
    `生成时间：${result.generatedAt} ｜ 浏览器引擎：${result.engine || '—'} ｜ 需求项：${totals.itemCount ?? result.items.length}（命中 ${totals.matched ?? 0}）`,
  );
  lines.push('');
  lines.push('> 数据来自立创商城网页实时抓取；价格/库存为页面展示值（价格含税），下单前请以立创商城页面为准。');
  lines.push('> 数据手册已下载到 `datasheets/`，并用参数正则检查了 PDF 文本（列出命中项与页码片段）；未检出项需人工查阅数据手册。');
  lines.push('');

  lines.push('## 选型总表');
  lines.push('');
  lines.push('| # | 需求项 | 数量 | 入口 | 选用编号 | 型号 | 品牌 | 封装 | 单价(CNY) | 小计(CNY) | 库存 | 库别 | 数据手册 |');
  lines.push('|---:|---|---:|---|---|---|---|---|---:|---:|---|---|---|');
  result.items.forEach((item, idx) => {
    const s = item.selected;
    if (s) {
      lines.push(
        `| ${idx + 1} | ${cell(item.name)} | ${item.qty} | ${cell(flowLabel(item.search?.flow))} | ${mdLink(s.code, s.url)} | ${cell(s.model)} | ${cell(s.brand)} | ${cell(s.packageName)} | ${formatPrice(s.unitPrice)} | ${formatPrice(s.subtotal)} | ${cell(stockLabel(s))} | ${libraryLabel(s)} | ${cell(datasheetSummary(s))} |`,
      );
    } else {
      lines.push(
        `| ${idx + 1} | ${cell(item.name)} | ${item.qty} | ${cell(flowLabel(item.search?.flow))} | — | — | — | — | — | — | — | — | ${cell(STATUS_LABELS[item.status] || item.status)} |`,
      );
    }
  });
  lines.push('');
  lines.push(
    `**合计估算：${formatPrice(totals.totalSubtotal)}**（按各料起订量与阶梯单价估算，未含运费；未匹配项未计入）`,
  );
  if (result.notes) {
    lines.push('');
    lines.push(`项目备注：${result.notes}`);
  }
  lines.push('');

  lines.push('## 分项明细');
  result.items.forEach((item, idx) => {
    const s = item.selected;
    lines.push('');
    lines.push(`### ${idx + 1}. [${item.id}] ${item.name}${s ? '' : ` — ❌ ${STATUS_LABELS[item.status] || item.status}`}`);
    lines.push('');
    const reqParts = [`数量 ${item.qty}`];
    if (item.category) reqParts.push(`类目 ${Array.isArray(item.category) ? item.category.join(' / ') : item.category}`);
    if (item.constraints?.length) reqParts.push(`约束：${item.constraints.map((c) => c.text).join('；')}`);
    lines.push(`- 需求：${reqParts.join('；')}`);
    if (item.note) lines.push(`- 备注：${item.note}`);
    const flowText = flowLabel(item.search?.flow);
    const queryText = item.effectiveQuery ? `「${item.effectiveQuery}」` : '';
    lines.push(
      `- 入口：${flowText}${queryText}（${item.search?.pages ?? 0} 页 / 看到 ${item.search?.rowsSeen ?? 0} 条 / ${
        item.search?.totalText || '结果数未知'
      }；初筛通过 ${item.search?.passedConstraints ?? 0}，淘汰 ${item.search?.rejectedByConstraints ?? 0}）`,
    );

    if (s) {
      lines.push(`- **选用：${s.code} · ${s.model}**（${cell(s.brand)} · ${cell(s.packageName)} · ${cell(s.category)}）`);
      lines.push(...renderPrepare(s, '  '));
      if (item.alternatives?.length) {
        lines.push('');
        lines.push('  备选：');
        lines.push('  | 编号 | 型号 | 品牌 | 封装 | 单价 | 库存 | 评分 | 数据手册 |');
        lines.push('  |---|---|---|---|---:|---|---:|---|');
        for (const alt of item.alternatives) {
          lines.push(
            `  | ${mdLink(alt.code, alt.url)} | ${cell(alt.model)} | ${cell(alt.brand)} | ${cell(alt.packageName)} | ${formatPrice(alt.unitPrice)} | ${cell(stockLabel(alt))} | ${alt.score} | ${cell(datasheetSummary(alt))} |`,
          );
        }
        const altWithIssues = item.alternatives.filter((a) => a.datasheetInfo?.ok && a.datasheetInfo.notFound?.length);
        if (altWithIssues.length) {
          lines.push('');
          for (const alt of altWithIssues) {
            lines.push(`  - ${alt.code} 数据手册未见：${cell(alt.datasheetInfo.notFound.join('、'))}`);
          }
        }
      }
      const rejectedVerify = (item.trace?.verify || []).filter((v) => v.status === 'rejected');
      if (rejectedVerify.length) {
        lines.push('');
        lines.push('- 核验淘汰记录：');
        for (const v of rejectedVerify) {
          lines.push(`  - ${v.code}：${cell((v.failed || []).join('；') || v.reason || '')}`);
        }
      }
    } else {
      if (item.error) lines.push(`- 错误：${cell(item.error)}`);
      if (item.trace?.failureSummary?.length) {
        lines.push(`- 主要卡点：${item.trace.failureSummary.map((f) => `${f.label}（${f.count} 条）`).join('；')}`);
      }
      if (item.trace?.note) lines.push(`- 说明：${item.trace.note}`);
      const verifyIssues = (item.trace?.verify || []).filter((v) => v.status === 'rejected' || v.status === 'error');
      if (verifyIssues.length) {
        lines.push('- 核验记录：');
        for (const v of verifyIssues) {
          lines.push(`  - ${v.code || '—'} ${v.status}：${cell((v.failed || []).join('；') || v.reason || '')}`);
        }
      }
      if (item.trace?.nearest?.length) {
        lines.push('');
        lines.push('  最接近的候选：');
        lines.push('  | 编号 | 型号 | 品牌 | 封装 | 未通过约束 | 待核验约束 |');
        lines.push('  |---|---|---|---|---|---|');
        for (const n of item.trace.nearest) {
          lines.push(
            `  | ${n.code} | ${cell(n.model)} | ${cell(n.brand)} | ${cell(n.packageName)} | ${cell(n.reasons.join('；'))} | ${cell(n.unknown.join('；'))} |`,
          );
        }
      }
      lines.push('');
      if (item.status === 'login_required') {
        lines.push('- 建议：在自动打开的浏览器窗口里登录立创商城（`.lcsc-profile` 会保留登录态），或用 `--engine bsk` 连接已登录的浏览器后重跑 `--items ' + item.id + '`。');
      } else if (item.status === 'error') {
        lines.push('- 建议：检查网络/命令输出后重跑 `--items ' + item.id + '`（加 `LCSC_DEBUG=1` 可看堆栈）。');
      } else {
        lines.push('- 建议：放宽或修正约束、改用更具体的型号/关键词，或检查类目名是否与立创商城分类一致后重跑。');
      }
    }
  });

  lines.push('');
  lines.push('---');
  lines.push('生成工具：lcsc-part-finder（浏览器自动找料 Agent）');
  return `${lines.join('\n')}\n`;
}

function csvEscape(value) {
  const text = String(value ?? '');
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function buildBomCsv(result) {
  const header = [
    '项ID',
    '需求项',
    '需求数量',
    '下单数量',
    '编号',
    '型号',
    '品牌',
    '封装',
    '类目',
    '单价(CNY)',
    '小计(CNY)',
    '库存',
    '库别',
    '数据手册文件',
    '数据手册URL',
    '商品链接',
    '备注',
  ];
  const rows = [header.join(',')];
  for (const item of result.items) {
    const s = item.selected;
    if (s) {
      const ds = s.datasheetInfo;
      rows.push(
        [
          item.id,
          item.name,
          item.qty,
          s.pricing?.orderQty ?? item.qty,
          s.code,
          s.model,
          s.brand,
          s.packageName,
          s.category,
          s.unitPrice ?? '',
          s.subtotal ?? '',
          stockLabel(s),
          libraryLabel(s),
          ds?.ok ? ds.relativePath : '',
          ds?.url || s.datasheet || '',
          s.url,
          [
            s.moq && s.pricing?.orderQty > item.qty ? `按起订量 ${s.moq} 下单` : '',
            ds?.ok ? `数据手册命中 ${ds.foundCount}/${ds.totalChecks}` : ds?.error ? `数据手册不可用：${ds.error}` : '',
          ]
            .filter(Boolean)
            .join('；'),
        ]
          .map(csvEscape)
          .join(','),
      );
    } else {
      rows.push(
        [item.id, item.name, item.qty, '', '', '', '', '', '', '', '', '', '', '', '', '', STATUS_LABELS[item.status] || item.status]
          .map(csvEscape)
          .join(','),
      );
    }
  }
  return `${rows.join('\r\n')}\r\n`;
}

export function writeOutputs(result, outDir) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const reportPath = path.join(dir, 'report.md');
  const bomPath = path.join(dir, 'bom.csv');
  const jsonPath = path.join(dir, 'result.json');
  fs.writeFileSync(reportPath, buildReport(result), 'utf8');
  fs.writeFileSync(bomPath, `\ufeff${buildBomCsv(result)}`, 'utf8');
  fs.writeFileSync(jsonPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return { outDir: dir, reportPath, bomPath, jsonPath };
}
