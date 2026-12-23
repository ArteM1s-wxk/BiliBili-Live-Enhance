// node tests/run.mjs [Chrome 或 Edge 的可执行文件路径]
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const realFade = process.argv.includes('--fade');
const browser = process.argv.slice(2).find(arg => arg !== '--fade') || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync);
if (!browser) throw Error('请指定 Chrome 或 Edge 路径');
const script = readFileSync(new URL('../bilibili-live-danmaku-shell.user.js', import.meta.url));
const page = readFileSync(new URL('regression.html', import.meta.url));
const server = createServer((req, res) => {
  if (req.url === '/101' || req.url === '/101?fade') return res.end(page);
  // 保持页面加载到真实计时测试结束，让 --dump-dom 捕获动画采样结果。
  if (realFade && req.url === '/wait-for-animation') {
    return setTimeout(() => res.writeHead(204).end(), 7000);
  }
  if (req.url === '/shell.js') {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    return res.end(script);
  }
  res.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const { stdout } = await promisify(execFile)(browser, [
    '--headless', '--no-first-run', '--disable-background-networking',
    ...(realFade ? [] : ['--virtual-time-budget=30000']), '--dump-dom',
    'http://127.0.0.1:' + server.address().port + '/101' + (realFade ? '?fade' : ''),
  ], { timeout: 30000, windowsHide: true });
  const result = stdout.match(/<pre id="results">([\s\S]*?)<\/pre>/)?.[1];
  console.log(result || '测试未启动');
  if (!result?.endsWith('PASS')) process.exitCode = 1;
} finally {
  server.close();
}
