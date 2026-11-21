// 纯逻辑单测：在 node vm 里加载编译后的 shared.js，用假的媒体元素跑暂停/恢复状态机
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { createFrameParser, encodeFrame, quatFromYawPitchRoll } from '../tools/sim-pose.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

class FakeMedia {
  constructor(name, paused) { this.name = name; this.paused = paused; this.ended = false; this.listeners = new Map(); }
  pause() { this.paused = true; }
  play() { const was = this.paused; this.paused = false; if (was) this.emit('play'); return Promise.resolve(); }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
  removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
  emit(t) { for (const fn of [...(this.listeners.get(t) ?? [])]) fn(); }
}

export const loadShared = (extraGlobals = {}) => {
  const ctx = createContext({ URL, setTimeout, clearTimeout, Promise, Map, Set, console, ...extraGlobals });
  runInContext(readFileSync(`${ROOT}shared.js`, 'utf8'), ctx);
  // const 声明不挂在 global 上，借一段脚本把它们取出来
  return runInContext('({ inList, listEntry, sameSite, hostOf, pageHost, normalizeHostLine, addHost, removeHost, iconState, parseSettings, parsePause, spatialAzimuths, poseBasis, wsMediaSweep })', ctx);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const runUnit = async (check) => {
  const S = loadShared();

  // —— 域名规范化：popup 的“加入”按钮与 inList 必须同一套规则 ——
  check('pageHost 去掉 www. 且只认 http(s)',
    S.pageHost('https://www.Example.COM/a?b') === 'example.com' &&
    S.pageHost('http://sub.example.com:8080/') === 'sub.example.com' &&
    S.pageHost('chrome://extensions') === null && S.pageHost(undefined) === null);
  check('inList：www. 两边都可写，子域名算在上级条目里（与补丁 *://*.h/* 一致）',
    S.inList('example.com', ['www.example.com']) && S.inList('www.example.com', ['example.com']) &&
    S.inList('jp.example.com', ['example.com']) && S.inList('a.b.example.com', ['www.example.com']) &&
    !S.inList('example.com', ['jp.example.com']) && !S.inList('badexample.com', ['example.com']) &&
    !S.inList('example.org', ['example.com']) && S.inList('JP.Example.COM', ['example.com']));
  check('listEntry 返回命中的那一条', S.listEntry('jp.example.com', ['b.org', 'www.example.com']) === 'www.example.com' &&
    S.listEntry('x.io', ['b.org']) === null);
  {
    const hosts = ['www.example.com', 'b.org'];
    const added = S.addHost(hosts, S.pageHost('https://example.com/x'));
    const fresh = S.addHost(hosts, S.pageHost('https://www.new.io/'));
    const removed = S.removeHost(hosts, S.pageHost('https://www.example.com/'));
    const sub = S.addHost(hosts, S.pageHost('https://jp.example.com/'));
    const subRemoved = S.removeHost(hosts, S.pageHost('https://jp.example.com/'));
    check('子域名：已被上级条目覆盖不重复加入，在子域名上移除即移除上级条目',
      sub.length === 2 && subRemoved.length === 1 && subRemoved[0] === 'b.org', { sub, subRemoved });
    check('加入按钮：已在列表中不重复，新域名去 www. 后追加，移除按 inList 命中',
      added.length === 2 && fresh.at(-1) === 'new.io' && S.inList('new.io', fresh) &&
      removed.length === 1 && removed[0] === 'b.org', { added, fresh, removed });
  }
  check('normalizeHostLine 与 pageHost 结果一致',
    S.normalizeHostLine(' https://WWW.Example.com:443/path ') === S.pageHost('https://www.example.com/path'));

  // —— 图标状态优先级：静音 > 列表内 > 普通 ——
  check('图标优先级 muted > listed > normal',
    S.iconState(true, true) === 'muted' && S.iconState(true, false) === 'muted' &&
    S.iconState(false, true) === 'listed' && S.iconState(false, false) === 'normal');

  check('parseSettings 兜底', JSON.stringify(S.parseSettings({ hosts: ['a.com', 3], mode: 'collapse' })) ===
    JSON.stringify({ hosts: ['a.com'], escScope: 'current', mode: 'collapse', spatial: true, headTracking: false }));
  check('parseSettings：老版本设置里没有 spatial 时补默认值（开），显式的 false 原样保留',
    S.parseSettings({ hosts: [] }).spatial === true && S.parseSettings({ hosts: [], spatial: false }).spatial === false &&
    S.parseSettings({ hosts: [], spatial: 'yes' }).spatial === true);

  // —— 头部追踪：默认关；缺字段、非法值补默认，显式 true/false 原样保留 ——
  check('parseSettings：headTracking 缺字段补默认（关）、非法值当关、显式布尔原样保留',
    S.parseSettings({ hosts: [] }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: true }).headTracking === true &&
    S.parseSettings({ hosts: [], headTracking: false }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: 'yes' }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: 1 }).headTracking === false);

  // —— 四元数 -> forward/up：不推欧拉角，直接旋规范基向量 ——
  {
    const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
    const nearVec = (v, want, eps = 1e-6) =>
      Array.isArray(v) && v.length === 3 && v.every((x, i) => near(x, want[i], eps));
    const B = S.poseBasis;
    const half = Math.SQRT1_2;
    const id = B([1, 0, 0, 0]);
    const yaw90 = B([half, 0, half, 0]);
    const pitch90 = B([half, half, 0, 0]);
    const roll90 = B([half, 0, 0, half]);
    check('四元数换算：identity 的 forward=(0,0,-1)、up=(0,1,0)',
      Boolean(id) && nearVec(id.forward, [0, 0, -1]) && nearVec(id.up, [0, 1, 0]), id);
    check('四元数换算：绕 +Y 90° 的 forward=(-1,0,0)、up 不变',
      Boolean(yaw90) && nearVec(yaw90.forward, [-1, 0, 0]) && nearVec(yaw90.up, [0, 1, 0]), yaw90);
    check('四元数换算：绕 +X 90° 的 forward=(0,1,0)、up=(0,0,1)',
      Boolean(pitch90) && nearVec(pitch90.forward, [0, 1, 0]) && nearVec(pitch90.up, [0, 0, 1]), pitch90);
    check('四元数换算：绕 +Z 90° 时 forward 不变、up=(-1,0,0)',
      Boolean(roll90) && nearVec(roll90.forward, [0, 0, -1]) && nearVec(roll90.up, [-1, 0, 0]), roll90);
    const scaled = B([2, 0, 0, 0]);
    check('四元数换算：长度不为 1 时先归一化（[2,0,0,0] 等价 identity）',
      Boolean(scaled) && nearVec(scaled.forward, [0, 0, -1]) && nearVec(scaled.up, [0, 1, 0]), scaled);
    check('四元数换算：坏输入返回 null（非数组、长度不对、NaN、零四元数）',
      B(null) === null && B([1, 0, 0]) === null && B([1, 0, 0, Number.NaN]) === null &&
      B([0, 0, 0, 0]) === null && B('q') === null);
  }

  // —— 模拟 host 的 yaw 方向：正角度 = 头向右转（forward 转向 +X） ——
  {
    const B = S.poseBasis;
    const q0 = quatFromYawPitchRoll(0, 0, 0);
    const qr = quatFromYawPitchRoll(90, 0, 0);
    const b0 = B(q0);
    const br = B(qr);
    check('模拟姿态：yaw=0 是单位四元数，yaw=+90° 时 forward≈(+1,0,0)（向右转）',
      Boolean(b0) && Boolean(br) && Math.abs(b0.forward[0]) < 1e-6 &&
      Math.abs(br.forward[0] - 1) < 1e-6 && Math.abs(br.forward[2]) < 1e-6, { q0, qr, br });
  }

  // —— Native Messaging 帧：4 字节小端长度 + UTF-8 JSON，逐字节喂也要正确切帧 ——
  {
    const got = [];
    const parser = createFrameParser((m) => got.push(m));
    const frames = [
      { cmd: 'zero' },
      { cmd: 'stop' },
      { seq: 1, t: 0.1, q: [1, 0, 0, 0], yaw: 0, pitch: 0, roll: 0 },
    ];
    const wire = Buffer.concat(frames.map(encodeFrame));
    for (const byte of wire) parser(Buffer.from([byte]));
    check('原生帧解析：逐字节喂入（头与 JSON 都跨 chunk）仍解析出全部帧',
      JSON.stringify(got) === JSON.stringify(frames), got);
  }
  {
    const got = [];
    const parser = createFrameParser((m) => got.push(m));
    const a = encodeFrame({ cmd: 'zero' });
    const b = encodeFrame({ cmd: 'stop' });
    parser(Buffer.concat([a, b.subarray(0, 3)]));   // 第二帧只有长度头的一半
    parser(b.subarray(3, 8));                        // 继续到 JSON 中间
    parser(b.subarray(8));                           // 收尾
    check('原生帧解析：一个 chunk 里多帧 + 下一帧被切成三段',
      JSON.stringify(got) === JSON.stringify([{ cmd: 'zero' }, { cmd: 'stop' }]), got);
  }

  // —— 空间音频的方位分配：0 到 5 路查表，更多路数均匀铺开，都在 [-60, 60] 内 ——
  check('方位分配：0 到 5 路按定好的表（一路在正前，两路分居左右）',
    JSON.stringify(S.spatialAzimuths(0)) === '[]' &&
    JSON.stringify(S.spatialAzimuths(1)) === '[0]' &&
    JSON.stringify(S.spatialAzimuths(2)) === '[-30,30]' &&
    JSON.stringify(S.spatialAzimuths(3)) === '[-60,0,60]' &&
    JSON.stringify(S.spatialAzimuths(4)) === '[-60,-20,20,60]' &&
    JSON.stringify(S.spatialAzimuths(5)) === '[-60,-30,0,30,60]',
    { two: S.spatialAzimuths(2), four: S.spatialAzimuths(4) });

  {
    // 6 路及以上：首尾顶到 ±60，从 -60 到 60 等距（角度取到 0.1 度，所以允许 0.05 的取整误差）
    const even = (n) => {
      const a = S.spatialAzimuths(n);
      const ideal = (i) => -60 + (120 * i) / (n - 1);
      const steps = a.slice(1).map((v, i) => v - a[i]);
      return a.length === n && a[0] === -60 && a[n - 1] === 60 &&
        a.every((v, i) => Math.abs(v - ideal(i)) <= 0.05 + 1e-9) &&
        a.every((v, i) => i === 0 || v > a[i - 1]) &&
        Math.max(...steps) - Math.min(...steps) <= 0.11;
    };
    check('方位分配：6 路及以上在 [-60, 60] 上等距铺开，偶数路数关于 0 对称，奇数路数有一路在正前',
      even(6) && even(7) && even(8) && even(9) && even(20) &&
      S.spatialAzimuths(6)[1] === -36 && S.spatialAzimuths(7)[3] === 0 &&
      S.spatialAzimuths(9)[1] === -45 && S.spatialAzimuths(20)[19] === 60,
      { six: S.spatialAzimuths(6), eight: S.spatialAzimuths(8), nine: S.spatialAzimuths(9) });
  }

  // —— 暂停/恢复状态机：只恢复被本功能暂停的元素 ——
  const frame = () => {
    const els = [];
    const win = {};
    const doc = { querySelectorAll: () => els };
    const sweep = loadShared({ window: win, document: doc, Object }).wsMediaSweep;
    return { els, win, sweep };
  };
  {
    const f = frame();
    const playing = new FakeMedia('playing', false);
    const already = new FakeMedia('already', true);   // 进入暂停前就是暂停的
    const detached = new FakeMedia('detached', false); // new Audio()，不在 DOM 上
    f.els.push(playing, already);
    f.win.__wsMedia = () => [detached, playing];
    const n1 = await f.sweep('pause', 'T1', 50);
    const afterPause = [playing.paused, already.paused, detached.paused];
    const n2 = await f.sweep('resume', 'T1', 50);
    check('暂停只碰在播的（含游离 Audio），恢复只放记过的',
      n1 === 2 && afterPause.every(Boolean) && n2 === 2 && !playing.paused && !detached.paused && already.paused,
      { n1, n2, already: already.paused });
    const n3 = await f.sweep('resume', 'T1', 50);
    check('恢复后记录清空，重复恢复不再动', n3 === 0);
  }
  {
    const f = frame();
    const a = new FakeMedia('a', false);
    const b = new FakeMedia('b', false);
    f.els.push(a, b);
    await f.sweep('pause', 'T2', 50);
    // 暂停期间用户手动播放 b 并一直播（>takeover），之后又自己暂停 b
    b.play();
    await sleep(80);
    b.pause();
    // a 被短暂“播放→暂停”（三连空格前两下的副作用），不算接手
    a.play(); a.pause();
    await sleep(80);
    const n = await f.sweep('resume', 'T2', 50);
    check('暂停期间被用户接手的不恢复，短暂抖动的照常恢复', n === 1 && !a.paused && b.paused, { n, a: a.paused, b: b.paused });
  }
  {
    const f = frame();
    const a = new FakeMedia('a', false);
    f.els.push(a);
    await f.sweep('pause', 'OLD', 50);
    const n = await f.sweep('resume', 'NEW', 50);
    check('token 不符（上一轮遗留）不恢复', n === 0 && a.paused);
  }
  check('parsePause 兜底', S.parsePause(null).paused === false && S.parsePause({ paused: true, token: 'x' }).token === 'x');
};
