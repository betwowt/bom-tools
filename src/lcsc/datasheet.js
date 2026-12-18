// 数据手册 PDF：下载（带缓存）、文本抽取（pdf-parse）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFParse } from 'pdf-parse';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

export function sanitizeFilePart(value) {
  return String(value ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
}

/** 候选的数据手册地址：只用详情页给出的国内站 PDF（atta/static.szlcsc.com），不再兜底到 lcsc.com 全球站。 */
export function datasheetUrls(candidate) {
  const urls = [];
  if (candidate.datasheet && /^https?:\/\//i.test(candidate.datasheet)) urls.push(candidate.datasheet);
  return [...new Set(urls)];
}

export async function fetchPdfBuffer(url, { timeoutMs = 45000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'application/pdf,*/*' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    const head = buffer.subarray(0, 5).toString('latin1');
    if (head !== '%PDF-') throw new Error('返回内容不是 PDF');
    return buffer;
  } finally {
    clearTimeout(timer);
  }
}

export async function extractPdf(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    const pages = (result.pages || []).map((p, idx) => ({
      num: Number(p.num) || idx + 1,
      text: String(p.text || ''),
    }));
    const text = pages.length ? pages.map((p) => p.text).join('\n') : String(result.text || '');
    return { totalPages: Number(result.total) || pages.length, pages, text };
  } finally {
    try {
      await parser.destroy?.();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 下载数据手册到 dir（保留一份最终文件），并在 cacheDir 按 URL 缓存 PDF。
 * @returns {Promise<{ok:boolean, path?:string, url?:string, bytes?:number, cached?:boolean, error?:string}>}
 */
export async function downloadDatasheet(candidate, { dir, cacheDir, logger = () => {} } = {}) {
  const urls = datasheetUrls(candidate);
  if (!urls.length) return { ok: false, error: '商品页没有数据手册链接' };
  if (!dir) return { ok: false, error: '未指定数据手册保存目录' };
  fs.mkdirSync(dir, { recursive: true });
  if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });

  const baseName = `${sanitizeFilePart(candidate.code || 'part')}_${sanitizeFilePart(candidate.model || 'datasheet') || 'datasheet'}`;
  const finalPath = path.join(dir, `${baseName}.pdf`);
  try {
    const stat = fs.statSync(finalPath);
    if (stat.isFile() && stat.size > 200) {
      return { ok: true, path: finalPath, url: urls[0], bytes: stat.size, cached: true };
    }
  } catch {
    /* 还没有下载过 */
  }

  const errors = [];
  for (const url of urls) {
    try {
      const cacheFile = cacheDir ? path.join(cacheDir, `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 20)}.pdf`) : null;
      if (cacheFile && fs.existsSync(cacheFile) && fs.statSync(cacheFile).size > 200) {
        fs.copyFileSync(cacheFile, finalPath);
        return { ok: true, path: finalPath, url, bytes: fs.statSync(finalPath).size, cached: true };
      }
      logger(`  ↳ 下载数据手册 ${url}`);
      const buffer = await fetchPdfBuffer(url);
      if (cacheFile) fs.writeFileSync(cacheFile, buffer);
      fs.writeFileSync(finalPath, buffer);
      return { ok: true, path: finalPath, url, bytes: buffer.length, cached: false };
    } catch (error) {
      errors.push(`${url}：${error.message}`);
    }
  }
  return { ok: false, error: `数据手册下载失败（${errors.join('；')}）` };
}
