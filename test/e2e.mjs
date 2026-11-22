// 端到端：在 smoke 起的那个独立 Chrome 里，跑三连空格、图标三态、popup 加入/移除、种子、全屏
import { existsSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { EXT_ID, SPACE, attachWorker, openPage, sleep } from './chrome.mjs';
import { loadShared } from './unit.mjs';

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

  /* ---------- 站点补丁的注册：重复执行不报错，结果与设置一致 ---------- */
  // 回归：重载扩展后错误列表里出现 Uncaught (in promise) Error: Duplicate script ID 'tc-patch'。
  // 它来自两次同步交错（各自查询、各自注册）。串行链挡住了后台自己的交错，
  // 这里绕过串行链直接并发跑单次同步：单次同步自己就要经得起重复和交错。
  const settings0 = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'])`);
  const patchMatches = () => W(`chrome.scripting.getRegisteredContentScripts({ ids: ['tc-patch'] })
    .then((r) => (r[0] ? [...(r[0].matches ?? [])].sort() : null))`);
  // 只写设置：同步由后台的 storage.onChanged 自己排
  const writeHosts = (hosts) => W(`chrome.storage.sync.set({ 'tc.settings': { ...${JSON.stringify(settings0)}, hosts: ${JSON.stringify(hosts)} } })`);
  // 写设置后再排一次同步并等它跑完：返回时注册表已经反映这份设置
  const setHosts = async (hosts) => { await writeHosts(hosts); await W(`syncPatchScript()`); };
  const syncThrice = () => W(`Promise.allSettled([syncPatchScriptOnce(), syncPatchScriptOnce(), syncPatchScriptOnce()])
    .then((rs) => rs.map((r) => (r.status === 'fulfilled' ? 'ok' : String(r.reason?.message ?? r.reason))))`);
  const allOk = (rs) => rs.length === 3 && rs.every((r) => r === 'ok');
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const waitMatches = async (want) => {
    let got = await patchMatches();
    for (let i = 0; i < 40 && !same(got, want); i++) { await sleep(50); got = await patchMatches(); }
    return got;
  };
  const dropPatch = () => W(`chrome.scripting.unregisterContentScripts({ ids: ['tc-patch'] }).catch(() => undefined)`);
  // 别处抢先注册一份域名过时的条目（其余字段与后台注册的相同），不等它登记完就跑一轮同步
  const raceStale = () => W(`(async () => {
      const text = (p) => p.then(() => 'ok', (e) => String(e?.message ?? e));
      const other = text(chrome.scripting.registerContentScripts([{ id: 'tc-patch', matches: ['*://*.stale.test/*'], js: ['patch.js'],
        runAt: 'document_start', allFrames: false, world: 'MAIN', persistAcrossSessions: true }]));
      const mine = text(syncPatchScriptOnce());
      return { other: await other, mine: await mine };
    })()`);
  const P1 = ['*://*.p1.test/*'];
  const P2 = ['*://*.p2.test/*'];
  const matches0 = await patchMatches();

  await setHosts(['p1.test']);
  const again = await syncThrice();
  const m1 = await patchMatches();
  check('站点补丁：已注册时同一时刻重复同步三次，都不报 Duplicate script ID，条目与设置一致',
    allOk(again) && same(m1, P1), { again, matches: m1 });

  await dropPatch();
  const fresh = await syncThrice();
  const m2 = await patchMatches();
  check('站点补丁：未注册时同一时刻重复同步三次，都成功，留下一份与设置一致的条目',
    allOk(fresh) && same(m2, P1), { fresh, matches: m2 });

  // 正在登记的条目查询看不到，注册却撞上 Duplicate：这一轮要把它更新成设置里的域名
  await dropPatch();
  const raced = await raceStale();
  const m3 = await patchMatches();
  check('站点补丁：撞上别处刚注册的过时条目时改为更新，条目与设置一致',
    raced.other === 'ok' && raced.mine === 'ok' && same(m3, P1), { raced, matches: m3 });

  // 只改设置，不手动排同步：后台自己同步，之后打开的页面按新域名注入
  // （patch.js 把 Document.prototype.hasFocus 换成自己的函数；页面没开到目标域名时记 null）
  await writeHosts(['p2.test']);
  const m4 = await waitMatches(P2);
  const patched = async (host) => {
    const pg = await openPage(c, url(host, '/blank'));
    const on = await c.eval(`location.hostname === ${JSON.stringify(host)}
      ? !/native code/.test(Document.prototype.hasFocus.toString()) : null`, pg.sessionId);
    await c.send('Target.closeTarget', { targetId: pg.targetId });
    return on;
  };
  const inj = { p1: await patched('p1.test'), p2: await patched('p2.test') };
  check('站点补丁：改设置后后台自己同步，新域名的页面被注入、旧域名不再注入',
    same(m4, P2) && inj.p2 === true && inj.p1 === false, { matches: m4, inj });

  // 清空域名：后台自己的那一轮和这里的三次并发执行
  await writeHosts([]);
  const emptied = await syncThrice();
  const gone = await waitMatches(null);
  const emptyAgain = await syncThrice();
  check('站点补丁：域名清空后条目被注销，同时和之后的重复同步都不报错',
    allOk(emptied) && gone === null && allOk(emptyAgain) && (await patchMatches()) === null, { emptied, gone, emptyAgain });

  // 域名为空时别处正在登记一份条目：查询看不到它，这一轮也要把它注销掉
  const racedEmpty = await raceStale();
  const m5 = await patchMatches();
  check('站点补丁：域名为空时撞上别处正在登记的条目，也把它注销', racedEmpty.mine === 'ok' && m5 === null, { raced: racedEmpty, matches: m5 });

  // 还原设置，后面的测试从安装时的状态继续（不打印域名本身；种子里没有域名时前后都是 null）
  await W(`chrome.storage.sync.set({ 'tc.settings': ${JSON.stringify(settings0)} }).then(() => syncPatchScript())`);
  const back = await patchMatches();
  check('站点补丁：还原设置后条目回到安装时的样子', same(back, matches0),
    { before: matches0?.length ?? null, after: back?.length ?? null });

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

  /* ---------- 按标签页定位的空间音频 ---------- */
  const shared = loadShared();
  const spatial = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsSpatial === 'function' ? window.__wsSpatial() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  const loud = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsLoud === 'function' ? window.__wsLoud() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  // 后台发给标签页的正是这一条（content 再转给页面），所以直接发等于跳过分配那一步
  const place = (id, on, az) => W(`chrome.tabs.sendMessage(${id}, { type: 'ws-place', on: ${on}, az: ${az}, el: 0 })`);
  const setSpatialSetting = (v) => W(`chrome.storage.sync.get('tc.settings')
    .then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatial: ${v} } }))`);
  // 后台按标签 index 排序（跨窗口时再按窗口）分配，测试用同一套排序算期望值
  const audibleIds = () => W(`chrome.tabs.query({ audible: true }).then((ts) => ts.filter((t) => t.id !== undefined)
      .sort((a, b) => (a.index - b.index) || (a.windowId - b.windowId)).map((t) => t.id))`);
  const brief = (s) => (s ? { on: s.on, az: s.az, n: s.panners.length } : null);

  // 先把开关关掉：后台这时不会再给谁发方位，下面手动摆的位置不会被它盖掉
  await setSpatialSetting(false);
  await sleep(800);
  const beforeOff = await audibleIds();
  const offState = [];
  for (const id of beforeOff) offState.push(brief(await spatial(id)));
  check('设置里关掉空间音频：正在发声的标签页也回到直连（on: false）',
    beforeOff.length >= 2 && offState.every((s) => s && s.on === false && s.n === 0), { beforeOff, offState });

  // 位置那几项用一个同源 <audio> 的页面：media 页的视频跨域取音频流，进不了音频图。
  // 这个标签页自己开：先给它的 session 打开 WebAudio 域，再看扩展建出来的音频图。
  // 域打开之前创建的节点不会补发事件，所以要赶在导航之前打开（这样连限幅器都看得见）。
  const { targetId: fTarget } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: FS } = await c.send('Target.attachToTarget', { targetId: fTarget, flatten: true });
  await c.send('Page.enable', {}, FS);
  await c.send('WebAudio.enable', {}, FS);
  const graphFrom = c.events.length;
  await c.send('Page.navigate', { url: url('f.test', '/') }, FS);
  for (let i = 0; i < 60; i++) {
    if (await c.eval('document.readyState', FS) === 'complete') break;
    await sleep(100);
  }
  const D = await openPage(c, url('d.test'));
  const E = await openPage(c, url('e.test'));
  await sleep(1600);

  const [idF, idD, idE] = [await tabId(url('f.test', '/')), await tabId(url('d.test')), await tabId(url('e.test'))];
  const audible = await audibleIds();
  check('空间音频：headless 里真实播放的标签页被 Chrome 算作 audible（后面几项的判据）',
    audible.includes(idF) && audible.includes(idD) && audible.includes(idE), { audible, idF, idD, idE });

  // WebAudio 域看到的是浏览器自己认的图：节点建了没有、谁连到谁，不是页面自己报的
  const graph = (from) => {
    const type = new Map();
    const edges = [];
    for (const e of c.events.slice(from)) {
      if (e.sessionId !== FS || typeof e.method !== 'string') continue;
      if (e.method === 'WebAudio.audioNodeCreated') type.set(e.params.node.nodeId, e.params.node.nodeType);
      if (e.method === 'WebAudio.nodesConnected') edges.push([e.params.sourceId, e.params.destinationId]);
    }
    return { type, edges };
  };

  const g0 = graph(graphFrom);
  const limiterId = [...g0.type.keys()].find((id) => g0.type.get(id) === 'DynamicsCompressor');
  const gainIds = new Set([...g0.type.keys()].filter((id) => g0.type.get(id) === 'Gain'));
  const hasPanner = (g) => [...g.type.values()].includes('Panner');
  check('音频图（浏览器视角）：媒体接进来时是 gain 直连限幅器，没有 panner',
    Boolean(limiterId) && g0.edges.some(([s, d]) => d === limiterId && gainIds.has(s)) && !hasPanner(g0),
    { types: [...g0.type.values()], edges: g0.edges, limiter: Boolean(limiterId) });

  const idle = await spatial(idF);
  check('空间音频：没收到方位时不建 panner（直连），媒体已经在音频图里',
    idle?.on === false && idle.panners.length === 0 && (await loud(idF))?.media >= 1,
    { spatial: brief(idle), media: (await loud(idF))?.media });

  const markOn = c.events.length;
  await place(idF, true, -45);
  await sleep(400);   // setTargetAtTime 的过渡（时间常数 0.05 秒）
  const g1 = graph(markOn);
  const pannerId = [...g1.type.keys()].find((id) => g1.type.get(id) === 'Panner');
  const intoPanner = g1.edges.filter(([, d]) => d === pannerId);
  const outOfPanner = g1.edges.filter(([s]) => s === pannerId);
  check('place(on: true)：音频图里出现 PannerNode，串在 gain 与限幅器之间（浏览器视角的连边）',
    Boolean(pannerId) && intoPanner.some(([s]) => gainIds.has(s)) &&
    outOfPanner.some(([, d]) => d === limiterId),
    { panner: Boolean(pannerId), into: intoPanner, out: outOfPanner, limiter: Boolean(limiterId) });

  const atLeft = await spatial(idF);
  const l0 = atLeft?.panners[0];
  check('place(on: true)：声像节点是 HRTF、单声道输入、无距离衰减（页面侧的参数）',
    atLeft?.on === true && atLeft.az === -45 && atLeft.panners.length >= 1 &&
    atLeft.panners.every((p) => p.panningModel === 'HRTF' && p.channelCount === 1 &&
      p.channelCountMode === 'explicit' && p.rolloffFactor === 0),
    { ...brief(atLeft), p: l0 });
  check('方位在左前方：az=-45 时 x≈-0.707、y=0、z≈-0.707（-Z 是正前）',
    Boolean(l0) && Math.abs(l0.x + Math.SQRT1_2) < 0.02 && Math.abs(l0.y) < 0.02 && Math.abs(l0.z + Math.SQRT1_2) < 0.02, l0);

  const markMove = c.events.length;
  await place(idF, true, 60);
  await sleep(400);
  const atRight = await spatial(idF);
  const r0 = atRight?.panners[0];
  const g2 = graph(markMove);
  check('换到右前方：位置平滑移动到 az=60（x≈+0.866、z≈-0.5），不重建节点',
    atRight?.az === 60 && Boolean(r0) && Math.abs(r0.x - Math.cos(Math.PI / 6)) < 0.02 &&
    Math.abs(r0.z + 0.5) < 0.02 && !hasPanner(g2), r0);

  const markOff = c.events.length;
  await place(idF, false, 0);
  await sleep(300);
  const g3 = graph(markOff);
  const off = await spatial(idF);
  const loudOff = await loud(idF);
  check('place(on: false)：gain 重新直连限幅器（浏览器视角里又能看到这条边，不再有连进 panner 的边）',
    g3.edges.some(([s, d]) => d === limiterId && gainIds.has(s)) && !g3.edges.some(([, d]) => d === pannerId),
    { edges: g3.edges });
  check('place(on: false)：声像节点被拆掉、方位清零，媒体仍留在音频图里',
    off?.on === false && off.az === 0 && off.panners.length === 0 &&
    (loudOff?.media ?? 0) >= 1 && Number.isFinite(loudOff?.db),
    { off: brief(off), media: loudOff?.media, db: loudOff?.db });

  // 打开开关：后台按可听集合重新分配，方位应与方位分配函数一致
  await setSpatialSetting(true);
  await sleep(900);
  const got = [];
  for (const id of audible) got.push(brief(await spatial(id)));
  const wantAz = shared.spatialAzimuths(audible.length);
  check('空间音频：可听标签按 index 排序拿到方位，与方位分配函数一致',
    got.every((g, i) => g && g.on === true && g.az === wantAz[i]),
    { audible, wantAz, got });
  check('两路以上同时发声时方位互不相同（分居左右，不只是都在正前）',
    new Set(got.map((g) => g?.az)).size === got.length && got.filter((g) => g?.az !== 0).length >= 2,
    got.map((g) => g?.az));

  // 停掉一路：它回到直连，剩下的按当前可听集合重排。
  // Chrome 把「刚才响过」也算作发声，暂停后要约 2.5 秒 audible 才回落，这里轮询等够
  await c.eval(`document.getElementById('v').pause()`, E.sessionId);
  let eGone = false;
  for (let i = 0; i < 24 && !eGone; i++) {
    await sleep(250);
    eGone = !(await audibleIds()).includes(idE);
  }
  await sleep(500);   // 让后台这次重算的消息落地
  const [atD, atE] = [await spatial(idD), await spatial(idE)];
  check('一个标签页停止发声：它回到直连，其余标签的方位随之重算',
    eGone && atE?.on === false && atE.panners.length === 0 && atD?.on === true,
    { eGone, d: brief(atD), e: brief(atE) });

  // popup 的开关：勾选立刻写进 storage；「保存」不能把它按默认值重新打开
  await c.eval(`document.getElementById('spatial').click()`, P);
  await sleep(400);
  const [uiSpatial, storedSpatial] = [
    await c.eval(`document.getElementById('spatial').checked`, P),
    await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'].spatial)`),
  ];
  check('popup 开关：勾选状态立刻写进 tc.settings', uiSpatial === storedSpatial, { ui: uiSpatial, stored: storedSpatial });

  await c.eval(`if (document.getElementById('spatial').checked) document.getElementById('spatial').click()`, P);
  await sleep(300);
  await c.eval(`document.getElementById('save').click()`, P);
  await sleep(500);
  const saved = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'])`);
  check('popup 的「保存」不会把空间音频开关按默认值（开）重置回去', saved.spatial === false, { spatial: saved.spatial });

  await setSpatialSetting(true);
  await sleep(300);

  /* ---------- 头部追踪：注入姿态 -> AudioListener ---------- */
  const poseMsg = (id, q, t = 0) => W(`chrome.tabs.sendMessage(${id}, { type: 'ws-pose', q: ${JSON.stringify(q)}, t: ${t} })`);
  const head = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsHead === 'function' ? window.__wsHead() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  const nearVec = (v, want, eps = 0.02) =>
    Array.isArray(v) && v.length === 3 && v.every((x, i) => Math.abs(x - want[i]) <= eps);
  const half = Math.SQRT1_2;

  const h0 = await head(idF);
  check('头部追踪：__wsHead 存在，有媒体的标签页里 AudioContext 已建好', Boolean(h0) && h0.hasCtx === true, h0);

  await poseMsg(idF, [half, 0, half, 0], 1.25);
  await sleep(350);
  const hYaw = await head(idF);
  check('头部姿态：q=绕 +Y 90° 时 listener.forward≈(-1,0,0)、up≈(0,1,0)（-Z 前、+Y 上）',
    Boolean(hYaw) && hYaw.frames > (h0?.frames ?? 0) && nearVec(hYaw.forward, [-1, 0, 0]) && nearVec(hYaw.up, [0, 1, 0]),
    hYaw);

  const q45 = Math.PI / 4;
  await poseMsg(idF, [Math.cos(q45 / 2), 0, Math.sin(q45 / 2), 0], 1.5);
  await sleep(350);
  const h45 = await head(idF);
  check('头部姿态：换到绕 +Y 45° 后 forward≈(-0.707,0,-0.707)，位置平滑过渡',
    Boolean(h45) && nearVec(h45.forward, [-Math.SQRT1_2, 0, -Math.SQRT1_2]) && nearVec(h45.up, [0, 1, 0]),
    h45);

  await poseMsg(idF, null, 0);
  await sleep(350);
  const hReset = await head(idF);
  check('头部姿态：q:null 把 listener 复位到 forward=(0,0,-1)、up=(0,1,0)',
    Boolean(hReset) && hReset.q === null && nearVec(hReset.forward, [0, 0, -1]) && nearVec(hReset.up, [0, 1, 0]),
    hReset);

  // 没有 AudioContext 的页面：姿态只被记住，不为它创建 context
  await openPage(c, url('g.test', '/blank'));
  await sleep(800);
  const idG = await tabId(url('g.test', '/blank'));
  const gh0 = await head(idG);
  await poseMsg(idG, [half, 0, half, 0], 2);
  await sleep(250);
  const gh1 = await head(idG);
  check('头部姿态：没有 AudioContext 的页面不建 context，只记住最近一帧',
    Boolean(gh0) && Boolean(gh1) && gh0.hasCtx === false && gh1.hasCtx === false &&
    gh1.frames > gh0.frames && gh1.forward === null && gh1.q !== null,
    { before: gh0, after: gh1 });

  // —— 整条链路：native host -> Native Messaging -> service worker -> content -> main-core ——
  const htOff = await c.eval(`document.getElementById('headTracking').checked`, P);
  const htStored = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  check('头部追踪默认关：popup 复选框与解析后的设置都是 false', htOff === false && htStored === false, { ui: htOff, stored: htStored });

  await c.eval(`document.getElementById('headTracking').click()`, P);
  await sleep(500);
  const htOn = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  check('popup 开关：勾选头部追踪立刻写进设置（后台据此连 host）', htOn === true, { stored: htOn });

  // 让 f.test 成为活动标签：页面内的采样定时器不被后台节流
  await W(`chrome.tabs.get(${idF}).then((t) => chrome.tabs.update(t.id, { active: true }))`);
  await sleep(1800);
  const live0 = await head(idF);
  await sleep(2000);
  const live1 = await head(idF);
  const elapsed = (live1?.lastArrival ?? 0) - (live0?.lastArrival ?? 0);
  const fps = elapsed > 0 ? ((live1?.frames ?? 0) - (live0?.frames ?? 0)) / (elapsed / 1000) : 0;
  check('整条链路：模拟 host 的帧经 Native Messaging 到达页面（帧率 25–60 Hz 量级）',
    Boolean(live1) && live1.frames > (live0?.frames ?? 0) + 20 && fps >= 20 && fps <= 70,
    { fps: Number(fps.toFixed(2)), frames: [live0?.frames, live1?.frames], q: live1?.q });

  // 页面侧采样：每帧的 host 单调时间 t 与页面到达时间 performance.now()
  const samples = await c.eval(`new Promise((resolve) => {
      const out = [];
      let last = null;
      const t0 = performance.now();
      const timer = setInterval(() => {
        const h = window.__wsHead ? window.__wsHead() : null;
        if (h && h.t !== null && h.lastArrival !== null && h.t !== last) {
          last = h.t;
          out.push({ t: h.t, at: h.lastArrival, f: h.forward, u: h.up });
        }
        if (performance.now() - t0 >= 1500) { clearInterval(timer); resolve(out); }
      }, 10);
    })`, FS);
  const rows = Array.isArray(samples) ? samples.filter((s) => typeof s.t === 'number' && typeof s.at === 'number') : [];
  // 到达间隔：相邻两帧在页面里的 performance.now() 差
  const intervals = rows.slice(1).map((s, i) => s.at - rows[i].at).filter((v) => v > 0).sort((a, b) => a - b);
  const ipick = (p) => intervals.length ? intervals[Math.min(intervals.length - 1, Math.floor(p * intervals.length))] : null;
  const arrival = { median: ipick(0.5), p95: ipick(0.95), max: ipick(0.999) };
  // 跨进程时钟没有共同原点：用 (到达时间 - host t) 的最小观测值当偏移估计。
  const deltas = rows.map((s) => s.at - s.t * 1000);
  const offset = deltas.length ? Math.min(...deltas) : 0;
  const lat = deltas.map((d) => Math.max(0, d - offset)).sort((a, b) => a - b);
  const pick = (p) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null;
  const latency = { n: lat.length, median: pick(0.5), p95: pick(0.95), max: pick(0.999) };
  const maxDev = rows.reduce((m, s) => {
    if (!Array.isArray(s.f)) return m;
    return Math.max(m, Math.abs(s.f[0]) + Math.abs(s.f[1]) + Math.abs(s.f[2] + 1));
  }, 0);
  check('整条链路：模拟姿态确实改变了 listener 朝向（不是停留在单位姿态）', maxDev > 0.02, { maxDev });
  check('整条链路：端到端延迟有实际样本（跨进程偏移按最小观测值估计）',
    latency.n >= 20 && latency.median !== null && latency.median >= 0 && latency.max !== null,
    { ...latency, intervalMs: arrival, offsetMs: Number(offset.toFixed(1)) });

  await c.eval(`document.getElementById('headTracking').click()`, P);
  await sleep(500);
  const htBack = await head(idF);
  const htStoredOff = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  check('关掉头部追踪：设置回 false，后台广播 q:null，listener 复位',
    htStoredOff === false && Boolean(htBack) && htBack.q === null &&
    nearVec(htBack.forward, [0, 0, -1]) && nearVec(htBack.up, [0, 1, 0]),
    { stored: htStoredOff, head: htBack });
}
