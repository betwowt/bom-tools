// 可选：把选中的料号导入 KiCad 工程 —— 复用 lcsc-browser-bridge-repo 的导入器。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

function run(cmd, args, { timeoutMs = 300000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { env: process.env, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export function resolveBridgeDir(explicit) {
  const candidates = [explicit, process.env.LCSC_BRIDGE_DIR, path.resolve(process.cwd(), '..', 'lcsc-browser-bridge-repo')].filter(Boolean);
  for (const candidate of candidates) {
    const dir = path.resolve(String(candidate));
    if (fs.existsSync(path.join(dir, 'server', 'bridge_server.py')) || fs.existsSync(path.join(dir, 'dist', 'LCSC-KiCad-Bridge.exe'))) return dir;
  }
  return null;
}

/**
 * 逐个料号调用 bridge 的 --import，把符号/封装/3D 模型写进 KiCad 工程。
 * @returns {Promise<{ok:boolean, error?:string, bridgeDir?:string, results:Array<{code:string, ok:boolean, output:string}>}>}
 */
export async function importPartsToKicad({ bridgeDir, kicadProject, codes, python = process.env.LCSC_PYTHON || 'python', logger = () => {} } = {}) {
  const dir = resolveBridgeDir(bridgeDir);
  if (!dir) {
    return { ok: false, error: '未找到 lcsc-browser-bridge-repo：用 --bridge 指定目录，或设置 LCSC_BRIDGE_DIR', results: [] };
  }
  const project = path.resolve(String(kicadProject || ''));
  if (!kicadProject || !fs.existsSync(project)) {
    return { ok: false, error: `KiCad 工程目录不存在：${project}`, bridgeDir: dir, results: [] };
  }
  const script = path.join(dir, 'server', 'bridge_server.py');
  const exe = path.join(dir, 'dist', 'LCSC-KiCad-Bridge.exe');
  const useScript = fs.existsSync(script);
  if (!useScript && !fs.existsSync(exe)) {
    return { ok: false, error: `${dir} 下找不到 server/bridge_server.py 或 dist/LCSC-KiCad-Bridge.exe`, bridgeDir: dir, results: [] };
  }
  const configPath = path.join(
    os.tmpdir(),
    `lcsc-finder-bridge-${crypto.createHash('sha1').update(project.toLowerCase()).digest('hex').slice(0, 8)}.json`,
  );
  const results = [];
  for (const code of codes) {
    logger(`  ↳ 导入 KiCad：${code}`);
    const args = useScript
      ? [script, '--config', configPath, '--project', project, '--import', code]
      : ['--config', configPath, '--project', project, '--import', code];
    const res = await run(useScript ? python : exe, args);
    const output = (res.stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ') || (res.stderr || '').trim().split(/\r?\n/).slice(-2).join(' | ');
    const ok = res.code === 0;
    results.push({ code, ok, output });
    logger(ok ? `  ✓ ${code} 已导入 KiCad` : `  ✗ ${code} 导入失败：${output}`);
  }
  return { ok: results.every((r) => r.ok), bridgeDir: dir, results };
}
