// node tests/run.mjs [Chrome 或 Edge 的可执行文件路径]
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const browser = process.argv[2] || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
].find(existsSync);
if (!browser) throw Error('请指定 Chrome 或 Edge 路径');
const script = readFileSync(new URL('../bilibili-live-danmaku-shell.user.js', import.meta.url));
const page = readFileSync(new URL('regression.html', import.meta.url));
const server = createServer((req, res) => {
  if (req.url === '/101') return res.end(page);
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
    '--virtual-time-budget=30000', '--dump-dom',
    'http://127.0.0.1:' + server.address().port + '/101',
  ], { timeout: 30000, windowsHide: true });
  const result = stdout.match(/<pre id="results">([\s\S]*?)<\/pre>/)?.[1];
  console.log(result || '测试未启动');
  if (!result?.endsWith('PASS')) process.exitCode = 1;
} finally {
  server.close();
}
