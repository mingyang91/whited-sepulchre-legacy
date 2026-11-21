// 端到端：在 smoke 起的那个独立 Chrome 里，跑三连空格、图标三态、popup 加入/移除、种子、全屏
import { existsSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { EXT_ID, SPACE, attachWorker, openPage, sleep } from './chrome.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

export async function e2e(c, worker, check, port) {
  let W = worker.eval;
  const attachWorkerAgain = async () => {
    const w = await attachWorker(c);
    if (w) W = w.eval;
    return w;
  };
  const url = (host, path = '/media') => `http://${host}:${port}${path}`;

  // —— 首次安装的种子：有本地 seed-settings.json 就用它的域名数，否则代码默认的 2 个（不打印域名本身） ——
  // 期望值取自扩展实际加载的 seed.js（构建产物），没有它就是代码默认的 2 个
  const expectHosts = existsSync(`${ROOT}seed.js`)
    ? (() => { const ctx = createContext({}); runInContext(readFileSync(`${ROOT}seed.js`, 'utf8'), ctx); return ctx.wsSeed.hosts.length; })()
    : 2;
  const seeded = await W(`chrome.storage.sync.get('tc.settings').then((o) => (o['tc.settings']?.hosts ?? []).length)`);
  check('首次安装用种子初始化设置', seeded === expectHosts, { hosts: seeded });

  // 把 smoke 前半段的旧标签关掉，免得干扰
  await W(`chrome.tabs.query({ url: 'http://127.0.0.1/*' }).then((ts) => chrome.tabs.remove(ts.map((t) => t.id)))`);

  const tabId = (u) => W(`chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === ${JSON.stringify(u)})?.id ?? -1)`);
  // 每个 frame 里每个 <video> 是否暂停：{ frameUrl: [paused...] }
  const videos = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id}, allFrames: true }, world: 'MAIN',
      func: () => [location.host, [...document.querySelectorAll('video')].map((v) => v.paused)] })
    .then((fs) => Object.fromEntries(fs.map((f) => f.result)))`);
  const pause = () => W(`chrome.storage.session.get('ws.pause').then((o) => o['ws.pause'] ?? null)`);
  // 既看代码打算设的状态，也看 Chrome 实际显示的标题（与图标一起设置）；两者一致才返回
  const icon = (id) => W(`(async () => {
      const want = iconLog.get(${id}) ?? null;
      const title = await chrome.action.getTitle(${id} === -1 ? {} : { tabId: ${id} });
      return want !== null && ICON_TITLE[want] === title ? want : 'mismatch:' + want + ':' + title;
    })()`);
  const settle = () => sleep(250);

  /* ---------- 三连空格：全局暂停 / 恢复 ---------- */
  const A = await openPage(c, url('a.test'));
  const B = await openPage(c, url('b.test', '/media/frame'));
  const C = await openPage(c, url('c.test'));
  await sleep(1500);
  const [ia, ib, ic] = [await tabId(url('a.test')), await tabId(url('b.test', '/media/frame')), await tabId(url('c.test'))];
  // C 的视频先被“手动”暂停：进入全局暂停前就停着的，恢复时不应被放起来
  await c.eval(`document.getElementById('v').pause()`, C.sessionId);
  const before = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('准备：A、B 及其跨域 iframe 的视频在播，C 已手动暂停',
    before.a['a.test:' + port]?.[0] === false && before.b['b.test:' + port]?.[0] === false &&
    before.b['other.test:' + port]?.[0] === false && before.c['c.test:' + port]?.[0] === true, before);

  const triple = async (sessionId, key = SPACE) => { for (let i = 0; i < 3; i++) { await c.key(sessionId, key); await sleep(60); } };

  // 页面脚本合成的三连空格 / 三连 Esc：isTrusted 为 false，都不生效
  await c.eval(`(() => { for (let i = 0; i < 3; i++) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    } })()`, A.sessionId);
  await settle();
  check('页面合成的三连空格不触发全局暂停', (await pause())?.paused !== true && (await videos(ia))['a.test:' + port]?.[0] === false,
    await pause());

  // 在输入框里打三个空格：不触发
  await c.eval(`document.getElementById('t').focus()`, A.sessionId);
  await triple(A.sessionId);
  await settle();
  check('输入框里连按三次空格不触发', (await pause())?.paused !== true, await pause());
  await c.eval(`document.activeElement.blur()`, A.sessionId);

  await triple(A.sessionId);
  await sleep(600);
  const p1 = await pause();
  const toggles = JSON.parse(await c.eval('JSON.stringify(window.__toggles ?? [])', A.sessionId));
  check('第三下空格不交给页面：播放器只切了前两下（停→播），没在扫描前再停一次',
    toggles.length === 2 && toggles[1] === 'playing', toggles);
  const mid = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('三连空格：所有标签（含跨域 iframe）在播的媒体都暂停',
    p1?.paused === true && p1.count === 3 &&
    mid.a['a.test:' + port]?.[0] === true && mid.b['b.test:' + port]?.[0] === true && mid.b['other.test:' + port]?.[0] === true,
    { count: p1?.count, mid });
  await sleep(150);
  check('暂停中图标为静音样式（全局与当前标签）', (await icon(-1)) === 'muted' && (await icon(ic)) === 'muted',
    { global: await icon(-1), active: await icon(ic) });

  // 暂停状态在 service worker 重启后仍在（存在 chrome.storage.session）：真的把 worker 停掉
  const tokenBefore = p1?.token;
  await c.send('ServiceWorker.enable', {}, A.sessionId);
  await c.send('ServiceWorker.stopAllWorkers', {}, A.sessionId);
  await sleep(400);
  const stopped = !(await c.send('Target.getTargets')).targetInfos.some((t) => t.targetId === worker.info.targetId);

  await triple(B.sessionId);   // 消息唤醒新的 worker，它从 storage.session 读回 token
  await sleep(1000);
  const w2 = await attachWorkerAgain();
  const p2 = await pause();
  const after = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('再三连空格：只恢复被暂停的那些，手动暂停的 C 保持暂停',
    p2?.paused === false && after.a['a.test:' + port]?.[0] === false && after.b['b.test:' + port]?.[0] === false &&
    after.b['other.test:' + port]?.[0] === false && after.c['c.test:' + port]?.[0] === true, { count: p2?.count, after });
  check('service worker 停掉重启后，暂停状态仍在并能正确恢复', stopped && Boolean(tokenBefore) && p2?.count === 3, { stopped, count: p2?.count });
  void w2;

  /* ---------- popup：加入 / 移除当前域名，图标跟着变 ---------- */
  // 把 A 设为活动标签，再在同一窗口开一个不活动的 popup.html 标签：popup 的“当前标签”就是 A
  const winA = await W(`chrome.tabs.get(${ia}).then((t) => chrome.tabs.update(t.id, { active: true }).then(() => t.windowId))`);
  await sleep(200);
  check('切换标签后刷新图标：不在列表中为普通样式', (await icon(ia)) === 'normal', await icon(ia));
  await W(`chrome.tabs.create({ windowId: ${winA}, url: chrome.runtime.getURL('popup.html'), active: false })`);
  let popup = null;
  for (let i = 0; i < 40 && !popup; i++) {
    const { targetInfos } = await c.send('Target.getTargets');
    popup = targetInfos.find((t) => t.type === 'page' && t.url === `chrome-extension://${EXT_ID}/popup.html`);
    if (!popup) await sleep(100);
  }
  const { sessionId: P } = await c.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true });
  await sleep(500);
  const ui = () => c.eval(`JSON.stringify({
      add: document.getElementById('siteAdd').hidden ? null : document.getElementById('siteAdd').textContent,
      state: document.getElementById('siteState').textContent,
      remove: !document.getElementById('siteRemove').hidden,
      pause: document.getElementById('pauseState').textContent })`, P).then(JSON.parse);
  const u0 = await ui();
  check('popup：不在列表中时显示“把 a.test 加入列表”', u0.add === '把 a.test 加入列表' && !u0.remove, u0);
  await c.eval(`document.getElementById('siteAdd').click()`, P);
  await sleep(400);
  const u1 = await ui();
  const listed = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'].hosts.includes('a.test'))`);
  check('popup：点加入后写入列表、显示“已在列表中”和移除按钮', listed && u1.add === null && u1.remove && u1.state.includes('已在列表中'), u1);
  check('加入后图标立即变为“列表内”样式', (await icon(ia)) === 'listed', await icon(ia));

  // 静音优先于列表内：用 popup 的按钮进入暂停
  await c.eval(`document.getElementById('pauseToggle').click()`, P);
  await sleep(600);
  const u2 = await ui();
  check('popup 暂停按钮：进入暂停、显示暂停中，列表内的标签图标也变静音',
    (await pause())?.paused === true && u2.pause.startsWith('暂停中') && (await icon(ia)) === 'muted', { ui: u2.pause, icon: await icon(ia) });
  await c.eval(`document.getElementById('pauseToggle').click()`, P);
  await sleep(600);
  check('popup 恢复按钮：退出暂停，图标回到列表内', (await pause())?.paused === false && (await icon(ia)) === 'listed',
    { ui: (await ui()).pause, icon: await icon(ia) });

  await c.eval(`document.getElementById('siteRemove').click()`, P);
  await sleep(400);
  const u3 = await ui();
  check('popup：移除后回到“加入”按钮，图标回到普通', u3.add === '把 a.test 加入列表' && (await icon(ia)) === 'normal', { u3, icon: await icon(ia) });

  // 标签 URL 变化也会刷新：把 A 导航到列表里的域名（先加 b.test 进列表）
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], hosts: [...o['tc.settings'].hosts, 'b.test'] } }))`);
  await sleep(500);   // 让设置变化引起的刷新先跑完，下面的变化只能来自 URL 变化
  const beforeNav = await icon(ia);
  await c.send('Page.navigate', { url: url('www.b.test') }, A.sessionId);
  await sleep(700);
  check('标签 URL 变化后刷新图标（www.b.test 命中 b.test）', beforeNav === 'normal' && (await icon(ia)) === 'listed', { beforeNav, after: await icon(ia) });

  /* ---------- 三连 Esc 与窗口全屏（关闭模式、折叠模式各一次） ---------- */
  const EscKey = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  const escRun = async (mode, tag) => {
    await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], escScope: 'current', mode: '${mode}' } }))`);
    const xu = url(`${tag}.test`);
    const winId = await W(`chrome.windows.create({ url: [${JSON.stringify(xu)}, ${JSON.stringify(url('y.test'))}] }).then((w) => w.id)`);
    await sleep(1200);
    await W(`chrome.windows.update(${winId}, { state: 'fullscreen' })`);
    await sleep(500);
    const { targetInfos } = await c.send('Target.getTargets');
    const xt = targetInfos.find((t) => t.url === xu);
    const { sessionId: X } = await c.send('Target.attachToTarget', { targetId: xt.targetId, flatten: true });
    await W(`chrome.tabs.query({ windowId: ${winId} }).then((ts) => chrome.tabs.update(ts.find((t) => t.url.includes('${tag}.test')).id, { active: true }))`);
    const st0 = await W(`chrome.windows.get(${winId}).then((w) => w.state)`);
    // 像人手一样按三次：按下后 120ms 松开。松开发给按下时的那个页面；
    // 如果那时页面已经被关掉，松开就送不到（macOS 上切到别的标签时也一样会丢，见 NOTES.md）
    let lostUp = false;
    for (let i = 0; i < 3; i++) {
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...EscKey }, X);
      await sleep(120);
      try { await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...EscKey }, X); } catch { lostUp = true; }
      await sleep(100);
    }
    // 1.65 s：越过 Chrome 长按 Esc 的 1.5 秒，早于兜底恢复的 1.9 秒，所以这里看到的是修复本身的效果
    await sleep(1650);
    const st1 = await W(`chrome.windows.get(${winId}, { populate: true }).then(async (w) => ({ state: w.state,
        tabs: w.tabs.map((t) => ({ u: t.url || t.pendingUrl, g: t.groupId, active: t.active })),
        collapsed: (await chrome.tabGroups.query({ windowId: w.id })).map((g) => g.collapsed) }))`);
    await W(`chrome.windows.remove(${winId})`);
    return { st0, st1, lostUp, X };
  };

  const close = await escRun('close', 'x');
  check('关闭模式：三连 Esc 关掉 x.test 后窗口仍保持全屏（1.65 s，兜底尚未介入）',
    close.st0 === 'fullscreen' && close.st1.state === 'fullscreen' && !close.st1.tabs.some((t) => t.u.includes('x.test')),
    { st0: close.st0, state: close.st1.state, lostUp: close.lostUp });

  const fold = await escRun('collapse', 'z');
  const zTab = fold.st1.tabs.find((t) => t.u.includes('z.test'));
  check('折叠模式：三连 Esc 折叠 z.test 并切走后窗口仍保持全屏（1.65 s，兜底尚未介入）',
    fold.st0 === 'fullscreen' && fold.st1.state === 'fullscreen' && zTab && zTab.g !== -1 && !zTab.active &&
    fold.st1.collapsed.includes(true), { st0: fold.st0, st1: fold.st1 });

  // 页面脚本合成的三连 Esc：isTrusted 为 false，不关标签（关闭模式下，真按键会把它关掉）
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], escScope: 'current', mode: 'close' } }))`);
  const synthUrl = url('s.test');
  const S = await openPage(c, synthUrl);
  await c.eval(`(() => { for (let i = 0; i < 3; i++) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    } })()`, S.sessionId);
  await sleep(600);
  const still = await W(`chrome.tabs.query({}).then((ts) => ts.some((t) => t.url === ${JSON.stringify(synthUrl)}))`);
  const result = still ? await c.eval('document.documentElement.dataset.tcResult ?? null', S.sessionId) : 'tab-closed';
  check('页面合成的三连 Esc 不触发关闭', still === true && result === null, { still, result });
}
