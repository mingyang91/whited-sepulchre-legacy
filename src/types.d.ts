type EscScope = 'current' | 'list';
type EscMode = 'close' | 'collapse';

interface Settings {
  hosts: string[];
  escScope: EscScope;
  mode: EscMode;
  /** 按标签页定位的空间音频；老版本存下来的设置里没有这一项，parseSettings 补默认值 */
  spatial: boolean;
  /** 头部追踪（Native Messaging 送进 AirPods 姿态）；默认关，host 不在时扩展照常工作 */
  headTracking: boolean;
}

/** 一帧头部姿态：q 为单位四元数 [w, x, y, z]（设备系 -Z 前、+Y 上），t 是 host 单调时钟秒数 */
interface PosePayload {
  q: number[] | null;
  t: number;
}

/** background -> content script 的姿态消息；q 为 null 表示复位到正前方 */
interface WsPoseMessage {
  type: 'ws-pose';
  q: number[] | null;
  t: number;
}

/** 四元数换算出来的设备系基向量，供 AudioListener 的 forward/up 使用 */
interface PoseBasis {
  q: [number, number, number, number];
  forward: [number, number, number];
  up: [number, number, number];
}

/** main-core 的头部姿态调试快照（只读普通值） */
interface HeadState {
  q: number[] | null;
  t: number | null;
  /** 收到并接受过多少帧，用于测更新频率 */
  frames: number;
  /** 最近一帧到达页面时的 performance.now()，用于端到端延迟估计 */
  lastArrival: number | null;
  hasCtx: boolean;
  forward: [number, number, number] | null;
  up: [number, number, number] | null;
}

/** 后台发给标签页 content script 的方位分配；content 再转成 { __tc: 'place' } 给页面 */
interface WsPlaceMessage {
  type: 'ws-place';
  /** 是否在 gain 与限幅器之间插 panner；为假时回到直连 */
  on: boolean;
  /** 水平方位角（度）：0 是正前，负值在左；本版取值在 [-60, 60] */
  az: number;
  /** 仰角（度）：本版恒为 0 */
  el: number;
}

/** main-core 里一路接了 panner 的声音的位置快照（__wsSpatial 的返回值，必须能结构化克隆） */
interface SpatialPannerState {
  panningModel: string;
  channelCount: number;
  channelCountMode: string;
  rolloffFactor: number;
  x: number;
  y: number;
  z: number;
}

/** main-core 的空间音频调试快照 */
interface SpatialState {
  on: boolean;
  az: number;
  el: number;
  /** 每一个已接管媒体一条；没有插入 panner 时为空 */
  panners: SpatialPannerState[];
}

/** 后台回给 content script 的 spatial-hello 结果 */
interface SpatialReply {
  ok: boolean;
  on: boolean;
  az: number;
  error?: string;
  /** 新标签页启动时顺带补发的最新姿态；没有姿态时为 null */
  pose?: PosePayload | null;
}

/** 每个标签页发出的心跳：BroadcastChannel 与 chrome.storage 共用同一形状 */
interface Beat {
  id: string;
  db: number;
  ts: number;
  playing: number;
}

/** 存进 chrome.storage 的心跳条目，playing 在旧版本里可能缺失 */
interface BoardEntry {
  id: string;
  db: number;
  ts: number;
  playing?: number;
}

/** 对端状态：心跳 + 本地推导出的滞后窗口 */
interface Peer extends BoardEntry {
  lastDb?: number;
  audibleUntil?: number;
}

interface ClosedTab {
  url: string;
  title?: string;
  index: number;
}

/** 一次“收起”记下的整组标签 */
interface ClosedEntry {
  host: string;
  windowId: number;
  at: number;
  tabs: ClosedTab[];
}

interface SwitchedWindow {
  windowId: number;
  id: number;
  url?: string | null;
  created?: boolean;
  method?: string;
  ok: boolean;
  activeAfter?: string | null;
}

interface CollapseResult {
  ok: boolean;
  host?: string;
  mode?: EscMode;
  error?: string;
  count?: number;
  closed?: number;
  windows?: number;
  paused?: number;
  switched?: SwitchedWindow[];
  groups?: { windowId: number; groupId: number; collapsed: boolean; firstIndex: number | null }[];
}

interface RestoreResult {
  ok: boolean;
  host?: string;
  error?: string;
  restored?: number;
  groupId?: number | null;
}

interface LoudState {
  db: number;
  shown: number;
  gain: number;
  count: number;
  peers: number;
  media: number;
}

/** 工具栏图标的三种状态，优先级 muted > listed > normal */
type IconState = 'normal' | 'listed' | 'muted';

/** 全局暂停模式，存在 chrome.storage.session（浏览器重启即清空） */
interface PauseState {
  paused: boolean;
  /** 本次暂停的标识，恢复时只认带这个标识的记录 */
  token: string;
  at: number;
  /** 进入暂停时实际暂停了多少个媒体 */
  count: number;
}

/** 某个 frame 里被全局暂停记下的一个媒体元素 */
interface WsHoldEntry {
  token: string;
  onPlay: () => void;
  /** 记录时是否在 DOM 上；new Audio() 这类游离元素为 false */
  connected: boolean;
}

/** 后台回给 popup 的暂停结果 */
interface PauseResult {
  ok: boolean;
  paused: boolean;
  count: number;
  error?: string;
}

/** 后台回给 popup 的“加入/移出列表”结果 */
interface ListResult {
  ok: boolean;
  host?: string;
  listed?: boolean;
  error?: string;
}

/** 构建时从 seed-settings.json 生成的 seed.js 写进的全局变量（可能不存在） */
declare var wsSeed: unknown;

/** service worker 的 importScripts（DOM lib 里没有） */
declare function importScripts(...urls: string[]): void;

interface Window {
  /** main-core 暴露给 background 的暂停入口 */
  __tcPause?: () => number;
  /** main-core 记下的全部媒体元素（含不在 DOM 上的 new Audio()） */
  __wsMedia?: () => HTMLMediaElement[];
  /** 全局暂停在本 frame 里记下的媒体（wsMediaSweep 维护） */
  __wsHold?: Map<HTMLMediaElement, WsHoldEntry>;
  /** main-core 的调试钩子 */
  __wsLoud?: () => LoudState;
  /** main-core 的空间音频调试钩子（只读快照，不含 AudioNode 本身） */
  __wsSpatial?: () => SpatialState;
  /** main-core 的头部姿态调试钩子：listener 的当前 forward/up 与最近一帧 */
  __wsHead?: () => HeadState;
}
