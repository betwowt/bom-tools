import { spawnSync } from 'node:child_process';

function loggedIn() {
  const check = spawnSync(process.execPath, ['src/cli.js','login-check','--json'], {encoding:'utf8',windowsHide:true});
  if (check.status !== 0) throw Error('无法完成登录状态检测，请先检查浏览器是否被占用');
  const result = JSON.parse(check.stdout);
  if (!result.ok) throw Error('登录状态检测失败，请在设置中检查浏览器');
  return result.loggedIn === true;
}
export function requireLogin() {
  if (loggedIn()) return;
  console.log('请在浏览器中完成立创登录并关闭窗口，随后自动复查。');
  spawnSync(process.execPath, ['src/cli.js','login-open'], {stdio:'inherit',windowsHide:true});
  if (!loggedIn()) throw Error('未登录，已停止本轮联网测试');
}
