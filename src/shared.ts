// background（importScripts）、popup（<script>）和 smoke 测试（node vm）共用的纯逻辑。
// 这是一个经典脚本：顶层声明进全局作用域，不能有 import/export。

const SETTINGS_KEY = 'tc.settings';
const PAUSE_KEY = 'ws.pause';
const DEFAULTS: Settings = {
  hosts: ['pornhub.com', 'missav.ws'],
  escScope: 'current',
  mode: 'close',
  spatial: true,
  headTracking: false,
};
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** 把 storage 里读出来的任意值收成合法的 Settings；缺字段用默认值补 */
const parseSettings = (raw: unknown): Settings => {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULTS, hosts: [...DEFAULTS.hosts] };
  const s = raw as Partial<Record<keyof Settings, unknown>>;
  return {
    hosts: Array.isArray(s.hosts)
      ? s.hosts.filter((h): h is string => typeof h === 'string')
      : [...DEFAULTS.hosts],
    escScope: s.escScope === 'list' ? 'list' : 'current',
    mode: s.mode === 'collapse' ? 'collapse' : 'close',
    // 老版本的设置里没有这一项：按默认值补上（缺省打开）
    spatial: typeof s.spatial === 'boolean' ? s.spatial : DEFAULTS.spatial,
    // 默认关：host 不在时扩展必须完全正常，不该因为没装原生程序就反复尝试或报错
    headTracking: typeof s.headTracking === 'boolean' ? s.headTracking : DEFAULTS.headTracking,
  };
};

/** 空间音频只做前方水平弧线：方位角绝对值上限（度） */
const SPATIAL_MAX_AZ = 60;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * 单位四元数 [w, x, y, z] -> 设备系的两个基向量。
 * 坐标约定：-Z 朝前、+Y 朝上。消费方不推欧拉角，直接拿 forward/up 喂给 AudioListener。
 * 输入不是 4 个有限数时返回 null；长度不为 1 时先归一化。
 */
const poseBasis = (raw: unknown): PoseBasis | null => {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const w = raw[0];
  const x = raw[1];
  const y = raw[2];
  const z = raw[3];
  if (!isFiniteNumber(w) || !isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null;
  const n = Math.hypot(w, x, y, z);
  if (!(n > 1e-9)) return null;
  const qw = w / n;
  const qx = x / n;
  const qy = y / n;
  const qz = z / n;

  // v' = v + 2w(q × v) + 2q × (q × v)
  const rotate = (vx: number, vy: number, vz: number): [number, number, number] => {
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + qw * tx + (qy * tz - qz * ty),
      vy + qw * ty + (qz * tx - qx * tz),
      vz + qw * tz + (qx * ty - qy * tx),
    ];
  };

  return {
    q: [qw, qx, qy, qz],
    forward: rotate(0, 0, -1),
    up: rotate(0, 1, 0),
  };
};

/**
 * 同时可听的声音有几路 -> 每路的水平方位角（度，0 是正前，负值在左）。
 * 调用方按标签 index 排序后传进来，所以同一组标签每次算出的方位一致。
 * 人只靠双耳时间差和强度差判断左右（见 NOTES.md），相邻两路隔开 30° 以上就分得开，
 * 所以 1 到 5 路用定好的表，6 路及以上在 [-60, 60] 上均匀铺开。
 */
const spatialAzimuths = (n: number): number[] => {
  if (!Number.isFinite(n) || n < 1) return [];
  const count = Math.floor(n);
  const fixed: Record<number, number[]> = {
    1: [0],
    2: [-30, 30],
    3: [-60, 0, 60],
    4: [-60, -20, 20, 60],
    5: [-60, -30, 0, 30, 60],
  };
  const hit: number[] | undefined = fixed[count];
  if (hit) return [...hit];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Number((-SPATIAL_MAX_AZ + (2 * SPATIAL_MAX_AZ * i) / (count - 1)).toFixed(1)));
  }
  return out;
};

/** URL -> 去掉 www. 的 hostname；拿不到就是 null */
const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
};

/** 只有 http(s) 页面才谈得上“加入列表”，返回规范化后的域名 */
const pageHost = (url: string | undefined): string | null => {
  if (!url || !/^https?:/i.test(url)) return null;
  const h = hostOf(url);
  return h ? h.toLowerCase() : null;
};

const sameSite = (a: string | null, b: string): boolean =>
  a !== null && (a === b || a === `www.${b}` || `www.${a}` === b);

/** 列表里规范化后的一条域名：去 www.、小写 */
const listKey = (h: string): string => String(h).trim().replace(/^www\./i, '').toLowerCase();

/**
 * 命中当前域名的那一条列表项（含子域名，与站点补丁的 *://*.h/* 匹配一致）：
 * 列表里有 example.com 时，example.com、www.example.com、jp.example.com 都算在列表中。
 * 没有命中返回 null。
 */
const listEntry = (host: string, hosts: string[]): string | null => {
  const h = listKey(host);
  if (!h) return null;
  for (const raw of hosts) {
    const k = listKey(raw);
    if (k && (h === k || h.endsWith(`.${k}`))) return raw;
  }
  return null;
};

const inList = (host: string, hosts: string[]): boolean => listEntry(host, hosts) !== null;

/** 用户在文本框里写的一行 -> 域名 */
const normalizeHostLine = (line: string): string => line.trim()
  .replace(/^[a-z]+:\/\//i, '')
  .replace(/\/.*$/, '')
  .replace(/:\d+$/, '')
  .replace(/^www\./i, '')
  .toLowerCase();

/** 加入列表：已在列表中（按 inList 判断）就原样返回 */
const addHost = (hosts: string[], host: string): string[] =>
  inList(host, hosts) ? [...hosts] : [...hosts, host];

/** 移出列表：去掉所有按 inList 规则命中这个域名的条目（在子域名上移除，就是移除它的上级条目） */
const removeHost = (hosts: string[], host: string): string[] =>
  hosts.filter((h) => !inList(host, [h]));

/** 图标状态：静音（全局暂停）优先，其次是“列表内”，最后是普通 */
const iconState = (paused: boolean, listed: boolean): IconState =>
  paused ? 'muted' : listed ? 'listed' : 'normal';

const parsePause = (raw: unknown): PauseState => {
  if (typeof raw !== 'object' || raw === null) return { paused: false, token: '', at: 0, count: 0 };
  const p = raw as Partial<Record<keyof PauseState, unknown>>;
  return {
    paused: p.paused === true,
    token: typeof p.token === 'string' ? p.token : '',
    at: typeof p.at === 'number' ? p.at : 0,
    count: typeof p.count === 'number' ? p.count : 0,
  };
};

/**
 * 在一个 frame 里执行“全局暂停 / 恢复”的那一半。
 * 由 chrome.scripting.executeScript 序列化后注入（MAIN world、allFrames），
 * 所以函数体只能用参数和页面自带的全局对象，不能引用本文件里的其他声明。
 *
 * - pause：只记录并暂停此刻“正在播放”的元素，已经暂停的不碰；记录带上本次的 token。
 * - resume：只播放用同一个 token 记录过、而且仍处于暂停的元素；记录随即清空。
 * - 记录之后用户自己把它放起来并且持续播放（play 之后 takeoverMs 仍在播），
 *   就算用户接手了，这个元素不再归本功能管。三连空格的前两下会让播放器
 *   “播放→暂停”来回一次，持续时间不到 600ms，所以不会误判成接手。
 */
function wsMediaSweep(action: 'pause' | 'resume', token: string, takeoverMs: number): Promise<number> {
  const w = window;
  let hold = w.__wsHold;
  if (!hold) {
    hold = new Map<HTMLMediaElement, WsHoldEntry>();
    Object.defineProperty(w, '__wsHold', { value: hold, configurable: true, enumerable: false });
  }
  const book = hold;

  const forget = (m: HTMLMediaElement): void => {
    const entry = book.get(m);
    if (!entry) return;
    book.delete(m);
    m.removeEventListener('play', entry.onPlay);
  };

  if (action === 'pause') {
    const list = new Set<HTMLMediaElement>(document.querySelectorAll<HTMLMediaElement>('video,audio'));
    // main-core 记着页面里 new Audio() 这类不在 DOM 上的元素（只在 top frame 有）
    if (typeof w.__wsMedia === 'function') for (const m of w.__wsMedia()) list.add(m);
    let n = 0;
    for (const m of list) {
      if (m.paused || m.ended) continue;
      forget(m);
      const onPlay = (): void => {
        setTimeout(() => {
          if (!m.paused && book.get(m)?.token === token) forget(m);
        }, takeoverMs);
      };
      book.set(m, { token, onPlay, connected: m.isConnected });
      m.pause();
      // pause() 同步把 paused 置真，之后的 play 事件只会来自别人的播放
      m.addEventListener('play', onPlay);
      n++;
    }
    return Promise.resolve(n);
  }

  const jobs: Promise<boolean>[] = [];
  for (const [m, entry] of [...book]) {
    forget(m);
    if (entry.token !== token || !m.paused) continue;
    // 暂停时在页面上、现在已被页面移除（单页应用换了路由）：别在看不见的地方放出声音
    if (entry.connected && !m.isConnected) continue;
    let p: Promise<void> | undefined;
    try { p = m.play(); } catch { continue; }
    jobs.push(Promise.race([
      Promise.resolve(p).then(() => true, () => false),
      // 还在缓冲的媒体 play() 可能很久才 resolve，算它已经恢复
      new Promise<boolean>((r) => setTimeout(() => r(true), 1500)),
    ]));
  }
  return Promise.all(jobs).then((r) => r.filter(Boolean).length);
}
