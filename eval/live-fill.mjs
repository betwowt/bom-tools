// Read-only, serial LCSC searches. Resume by running the same command again.
import fs from 'node:fs';
import path from 'node:path';
import { requireLogin } from './login.mjs';
import { EdgeEngine } from '../src/browser/edge-engine.js';
import { LcscSession } from '../src/lcsc/session.js';
import { searchUrl } from '../src/lcsc/url.js';
import { FileCache } from '../src/lcsc/cache.js';

const [reportPath, out = 'eval/results/live', n = '3'] = process.argv.slice(2);
if (!reportPath || !Number.isSafeInteger(+n) || +n < 1) throw Error('Usage: node eval/live-fill.mjs REPORT.json OUT_DIR PER_BOARD');
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const plan = new Map();
for (const {dir} of report.projects) {
  const codes = new Set();
  for (const row of report.failures) {
    if (row.dir !== dir || row.suite !== 'bom' || row.why !== 'miss') continue;
    const [code, , value] = row.wanted;
    if (!/^C[1-9]\d{0,9}$/.test(code) || /(?:^|[ /_-])(?:NC|DNP|DNI|DNF|不贴)(?:$|[ /_-])/i.test(value)) continue;
    codes.add(code);
    if (codes.size >= +n) break;
  }
  for (const code of codes) {
    if (!plan.has(code)) plan.set(code, []);
    plan.get(code).push(dir);
  }
}
requireLogin();
const engine = new EdgeEngine({headless:true});
const cache = new FileCache({dir:path.join(out, 'cache'),ttlMs:Infinity});
const session = new LcscSession({engine,cache,minDelayMs:1800});
const results = [];
fs.mkdirSync(out, {recursive:true});
try {
  for (const [code, dirs] of plan) {
    const url = searchUrl(code);
    const page = await session.searchPage(url);
    if (page.captcha) throw Error('立创要求安全验证，停止后续查询。');
    const row = page.rows.find(x=>x.code===code);
    results.push({code, dirs, found:!!row, priced:!!row?.prices?.length, model:row?.model, package:row?.packageName});
    fs.writeFileSync(path.join(out,'summary.json'), JSON.stringify({planned:plan.size,results},null,2));
    console.log(results.length + '/' + plan.size, code, row ? 'found' : 'no exact hit');
  }
} finally {
  await engine.close();
}

