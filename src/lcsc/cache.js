import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** 页面抓取结果的本地 JSON 缓存（按 URL 哈希，带 TTL；缓存失败不影响主流程）。 */
export class FileCache {
  constructor({ dir = '.lcsc-cache', ttlMs = 6 * 60 * 60 * 1000, enabled = true } = {}) {
    this.dir = path.resolve(dir);
    this.ttlMs = ttlMs;
    this.enabled = enabled;
  }

  key(kind, url) {
    const digest = crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 20);
    return `${kind}-${digest}`;
  }

  get(kind, url) {
    if (!this.enabled) return null;
    try {
      const file = path.join(this.dir, `${this.key(kind, url)}.json`);
      const entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!entry || typeof entry !== 'object' || !entry.data) return null;
      if (Date.now() - Number(entry.savedAt || 0) > this.ttlMs) return null;
      return entry.data;
    } catch {
      return null;
    }
  }

  set(kind, url, data) {
    if (!this.enabled || !data) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = path.join(this.dir, `${this.key(kind, url)}.json`);
      fs.writeFileSync(file, JSON.stringify({ savedAt: Date.now(), url, data }), 'utf8');
    } catch {
      /* 缓存只是加速，失败忽略 */
    }
  }
}
