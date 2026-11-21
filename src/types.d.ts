type EscScope = 'current' | 'list';
type EscMode = 'close' | 'collapse';

interface Settings {
  hosts: string[];
  escScope: EscScope;
  mode: EscMode;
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

interface Window {
  /** main-core 暴露给 background 的暂停入口 */
  __tcPause?: () => number;
  /** main-core 的调试钩子 */
  __wsLoud?: () => LoudState;
}
