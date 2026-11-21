// 端到端冒烟：启动真实 Chrome，把编译后的 patch.js / main-core.js 以 document_start 注入页面
// （等价于扩展 MAIN world 注入），检查：
//   1) 离焦守卫：hasFocus() 恒真、hidden 恒假、blur 监听注册不上
//   2) 网页全屏：requestFullscreen 变成 CSS 全屏，fullscreenElement 同步，exitFullscreen 还原
//   3) 响度均衡：媒体进了音频图，__tcPause 能暂停
//   4) 跨标签页：两个同源标签页互相看见（BroadcastChannel），HUD 因此出现
//   5) 扩展本体能在 Chrome 里加载（service worker 起来了）
// 用法：npm run smoke
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const CHROME = [
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => existsSync(p));

const PORT_HTTP = 8765;
const PORT_CDP = 9334;
const work = mkdtempSync(join(tmpdir(), 'tc-smoke-'));
const ext = join(work, 'ext');

const PAGE = `<!doctype html><meta charset="utf-8"><title>smoke</title>
<body><audio id="a" src="/tone.wav" loop></audio>
<video id="v" width="160" height="90" src="/tone.wav" muted loop></video>
<script>
  // 旧版 Tampermonkey 脚本的兼容节点：每 100 ms 重写自己，main-core 应该把它摘掉
  window.addEventListener('load', () => {
    const b = document.createElement('div');
    b.id = '__loud_badge';
    b.textContent = 'TM';
    document.body.appendChild(b);
    setInterval(() => { b.textContent = 'TM'; }, 100);
    // 真实播放器也是走 play()，自动播放不会触发被 patch 的方法
    document.getElementById('a').play().catch(() => {});
  });
</script>`;

// 1 秒 440 Hz 正弦（8 kHz / 16 bit 单声道）：真实样本才能测出电平
const wav = (() => {
  const rate = 8000;
  const n = rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), 44 + i * 2);
  return buf;
})();

const server = createServer((req, res) => {
  if (req.url === '/tone.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(wav);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async open() {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${PORT_CDP}/json/version`)).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const c = new Cdp(ws);
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      const p = c.pending.get(m.id);
      if (!p) return;
      c.pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    });
    return c;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async eval(expression, sessionId) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  close() { this.ws.close(); }
}

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
};

let browser;
const cleanup = () => {
  try { browser?.kill('SIGKILL'); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  rmSync(work, { recursive: true, force: true });
};

try {
  if (!CHROME) throw new Error('找不到 Chrome');
  cpSync(ROOT, ext, { recursive: true, filter: (src) => !/node_modules|build|test|scripts|\.git/.test(src) });
  await new Promise((r) => server.listen(PORT_HTTP, '127.0.0.1', r));

  browser = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${PORT_CDP}`,
    `--user-data-dir=${join(work, 'profile')}`,
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ], { stdio: 'ignore' });

  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${PORT_CDP}/json/version`); break; } catch { await sleep(250); }
  }
  const c = await Cdp.open();

  // 扩展本体加载（service worker 来自我们的 background.js）
  let worker;
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await c.send('Target.getTargets');
    worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'));
    if (worker) break;
    await sleep(250);
  }
  check('扩展加载（background.js 起为 service worker）', Boolean(worker), worker?.url.slice(0, 46));

  const patchSrc = readFileSync(join(ROOT, 'patch.js'), 'utf8');
  const coreSrc = readFileSync(join(ROOT, 'main-core.js'), 'utf8');

  const openTab = async (path) => {
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, sessionId);
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: patchSrc }, sessionId);
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: coreSrc }, sessionId);
    await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT_HTTP}${path}` }, sessionId);
    for (let i = 0; i < 60; i++) {
      if (await c.eval('document.readyState', sessionId) === 'complete') break;
      await sleep(100);
    }
    return sessionId;
  };

  const a = await openTab('/video/0');
  await sleep(2500);

  const probe = `(() => {
    const v = document.getElementById('v');
    const before = {
      loud: window.__wsLoud ? window.__wsLoud() : null,
      pause: typeof window.__tcPause,
      hud: document.getElementById('__ws_hud')?.style.display ?? 'missing',
      badge: document.querySelectorAll('#__loud_badge').length,
      hasFocus: document.hasFocus(),
      hidden: document.hidden,
      blurDropped: (() => { let hit = false; window.addEventListener('blur', () => { hit = true; }); return hit; })(),
    };
    v.requestFullscreen();
    const fsOn = { api: document.fullscreenElement === v, cls: v.classList.contains('__web_fs') };
    document.exitFullscreen();
    const fsOff = { api: document.fullscreenElement, cls: v.classList.contains('__web_fs') };
    return JSON.stringify({ before, fsOn, fsOff, paused: window.__tcPause() });
  })()`;

  const p = JSON.parse(await c.eval(probe, a));

  check('MAIN world 注入', p.before.loud !== null && p.before.pause === 'function', p.before.loud);
  check('媒体进了音频图', (p.before.loud?.media ?? 0) >= 1, p.before.loud?.media);
  check('单标签页不显示 HUD', p.before.hud === 'none', p.before.hud);
  check('TM 兼容节点被摘除', p.before.badge === 0, p.before.badge);
  check('离焦守卫', p.before.hasFocus === true && p.before.hidden === false, p.before);
  check('blur 监听被吞', p.before.blurDropped === false);
  check('网页全屏进入', p.fsOn.api === true && p.fsOn.cls === true, p.fsOn);
  check('网页全屏退出', p.fsOff.api === null && p.fsOff.cls === false, p.fsOff);
  check('__tcPause 暂停媒体', p.paused >= 1, p.paused);
  // 继续播，后面要看两个标签页都在播时的均衡面板
  await c.eval(`document.getElementById('a').play().catch(() => {})`, a);

  // 第二个同源标签页：BroadcastChannel 能看到对方，HUD 出现
  const b = await openTab('/video/1');
  await sleep(2500);
  const two = JSON.parse(await c.eval(`JSON.stringify({
    loud: window.__wsLoud(),
    hud: document.getElementById('__ws_hud')?.style.display ?? 'missing',
    rows: document.querySelectorAll('#__ws_rows > div').length,
  })`, a));
  check('跨标签页看见对方', (two.loud?.peers ?? 0) >= 1 && (two.loud?.count ?? 0) >= 2, two.loud);
  check('HUD 出现且两行', two.hud === 'block' && two.rows === 2, { hud: two.hud, rows: two.rows });

  await c.eval('window.__tcPause()', b);
} catch (err) {
  check('运行未抛错', false, String(err));
} finally {
  cleanup();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
