import { EdgeEngine } from './edge-engine.js';
import { BskEngine, bskStatus } from './bsk-engine.js';

/**
 * 创建浏览器引擎。
 * engine: 'auto'（bsk 已连接则用 bsk，否则本机 Edge/Chrome）| 'edge' | 'bsk'
 */
export async function createEngine({ engine = 'auto', logger = () => {}, ...opts } = {}) {
  if (engine === 'edge' || engine === 'playwright') {
    const e = new EdgeEngine({ ...opts, logger });
    await e.start();
    return e;
  }
  if (engine === 'bsk') {
    const e = new BskEngine({ ...opts, logger });
    await e.start();
    return e;
  }
  if (engine !== 'auto') throw new Error(`未知浏览器引擎：${engine}（可选 auto / edge / bsk）`);

  const status = await bskStatus({ bin: opts.bin, env: opts.env });
  if (status.connected) {
    try {
      const e = new BskEngine({ ...opts, logger });
      await e.start();
      logger('浏览器引擎：bsk（用户已登录浏览器）');
      return e;
    } catch (error) {
      logger(`bsk 引擎启动失败（${error.message}），改用本机 Edge/Chrome`);
    }
  }
  const e = new EdgeEngine({ ...opts, logger });
  await e.start();
  logger(`浏览器引擎：本机 Edge/Chrome（${e.headless ? '静默无头' : '可见'} · Playwright 持久化 profile）`);
  return e;
}

export { EdgeEngine, BskEngine, bskStatus };
