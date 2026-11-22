"use strict";
// 共用逻辑（SETTINGS_KEY、parseSettings、inList、wsMediaSweep……）在 shared.js；
// seed.js 由构建从本地 seed-settings.json 生成（gitignore），没有时用代码默认值。
importScripts('shared.js');
try {
    importScripts('seed.js');
}
catch { /* 没有本地种子 */ }
const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;
const CLOSED_KEY = 'tc.closed';
const getSettings = async () => {
    const stored = await chrome.storage.sync.get({ [SETTINGS_KEY]: DEFAULTS });
    return parseSettings(stored[SETTINGS_KEY]);
};
// 首次安装且 sync 里还没有设置时，用打包进扩展的种子（或代码默认值）初始化
const seedSettings = async () => {
    const stored = await chrome.storage.sync.get(SETTINGS_KEY);
    if (stored[SETTINGS_KEY] !== undefined)
        return false;
    const seed = typeof wsSeed === 'undefined' ? null : wsSeed;
    await chrome.storage.sync.set({ [SETTINGS_KEY]: parseSettings(seed ?? DEFAULTS) });
    return true;
};
// 站点补丁（离焦守卫 + 网页全屏）按设置里的域名动态注册，document_start 同步注入。
// 一轮同步：看一眼条目在不在，在就 updateContentScripts 原地换 matches（不再先注销后注册，
// 两次调用之间 service worker 被停掉也不会留下没有补丁的状态），不在就注册，设置里没有域名就注销。
// 看到的可能比 Chrome 的登记表慢一拍：正在登记的条目 getRegisteredContentScripts 看不到，
// register 却报 Duplicate script ID，update 报 not fully registered。所以失败了等一下重看，
// 试完还不行就把最后一次的错误原样抛出。同一份设置重复执行多少次，结果都一样；
// 不同设置之间谁后生效由 syncPatchScript 的串行链保证，不由这个函数保证。
// updateContentScripts 不改条目的 world（Chrome for Testing 158 实测）：要改这个字段得先注销。
const PATCH_ID = 'tc-patch';
const PATCH_RETRY_MS = [20, 100, 500];
const syncPatchScriptOnce = async () => {
    const { hosts } = await getSettings();
    const matches = hosts
        .map((h) => String(h).trim().replace(/^www\./, ''))
        .filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h))
        .map((h) => `*://*.${h}/*`);
    const script = {
        id: PATCH_ID,
        matches,
        js: ['patch.js'],
        runAt: 'document_start',
        allFrames: false,
        world: 'MAIN',
        persistAcrossSessions: true,
    };
    for (let attempt = 0;; attempt++) {
        try {
            const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [PATCH_ID] })).length > 0;
            if (!matches.length) {
                // 看不到也注销一次：正在登记的条目看不到，注销却能取消那次登记；
                // 本来就没有时 Chrome 报 Nonexistent script ID，那正是要的结果
                try {
                    await chrome.scripting.unregisterContentScripts({ ids: [PATCH_ID] });
                }
                catch (err) {
                    if (registered)
                        throw err;
                }
            }
            else if (registered) {
                await chrome.scripting.updateContentScripts([script]);
            }
            else {
                await chrome.scripting.registerContentScripts([script]);
            }
            return;
        }
        catch (err) {
            const wait = PATCH_RETRY_MS[attempt];
            if (wait === undefined)
                throw err;
            await new Promise((r) => setTimeout(r, wait));
        }
    }
};
// 安装时种子写入会触发 onChanged，与 onInstalled 自己的调用撞在一起；串起来跑，每次都重读设置
let patchChain = Promise.resolve();
const syncPatchScript = () => {
    patchChain = patchChain.then(syncPatchScriptOnce, syncPatchScriptOnce).catch(() => undefined);
    return patchChain;
};
// 在目标标签的所有 frame 里暂停正在播放的媒体（含 new Audio() 这种游离元素）
const pauseTabs = async (tabIds) => {
    let total = 0;
    for (const tabId of tabIds) {
        try {
            const frames = await chrome.scripting.executeScript({
                target: { tabId, allFrames: true },
                world: 'MAIN',
                func: () => {
                    // 收起的标签要保持安静：全局恢复不再管这些标签里记下的媒体
                    window.__wsHold?.clear();
                    if (typeof window.__tcPause === 'function')
                        return window.__tcPause();
                    let n = 0;
                    for (const m of document.querySelectorAll('video,audio')) {
                        const el = m;
                        if (!el.paused) {
                            el.pause();
                            n++;
                        }
                    }
                    return n;
                },
            });
            for (const f of frames)
                total += typeof f.result === 'number' ? f.result : 0;
        }
        catch {
            // chrome:// 页面、扩展页、已关闭的标签拿不到执行环境
        }
    }
    return total;
};
// 折叠之后跳到组后面的第一个标签；组已经在最后就新开一个
const switchAway = async (windowId, groupId) => {
    const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
    const grouped = tabs.filter((t) => t.groupId === groupId);
    if (!grouped.length)
        return null;
    const lastIdx = Math.max(...grouped.map((t) => t.index));
    const next = tabs.find((t) => t.index > lastIdx && t.groupId !== groupId);
    const activeOf = async () => (await chrome.tabs.query({ windowId, active: true }))[0] ?? null;
    const outside = (t) => !!t && t.groupId !== groupId;
    // 逐级加强：update 失败就用 highlight，还不行才把窗口拉到前台再试
    const activate = async (tab) => {
        let method = 'update';
        try {
            await chrome.tabs.update(tab.id ?? -1, { active: true });
        }
        catch { /* 后台窗口偶尔会拒 */ }
        let active = await activeOf();
        if (outside(active))
            return { active, method };
        method = 'highlight';
        try {
            await chrome.tabs.highlight({ windowId, tabs: [tab.index] });
        }
        catch { /* 分屏/不可高亮 */ }
        await new Promise((r) => setTimeout(r, 80));
        active = await activeOf();
        if (outside(active))
            return { active, method };
        method = 'focus';
        try {
            // 窗口已经在前台就别再 focus：少一次窗口级操作
            const win = await chrome.windows.get(windowId);
            if (!win.focused)
                await chrome.windows.update(windowId, { focused: true });
            await chrome.tabs.update(tab.id ?? -1, { active: true });
        }
        catch { /* 窗口已关闭 */ }
        await new Promise((r) => setTimeout(r, 80));
        active = await activeOf();
        return { active, method };
    };
    if (next) {
        const r = await activate(next);
        return {
            id: next.id ?? -1,
            url: next.url,
            created: false,
            method: r.method,
            activeAfter: r.active?.url ?? null,
            ok: outside(r.active),
        };
    }
    const created = await chrome.tabs.create({ windowId, active: true });
    const active = await activeOf();
    return {
        id: created.id ?? -1,
        url: created.pendingUrl ?? created.url,
        created: true,
        method: 'create',
        activeAfter: active?.url ?? null,
        ok: outside(active),
    };
};
const collapseGroup = async (host, byWindow) => {
    const groups = new Map(); // windowId -> groupId
    const groupedTabIds = [];
    for (const [windowId, list] of byWindow) {
        const tabIds = list.map((t) => t.id).filter((id) => id !== undefined);
        if (!tabIds.length)
            continue;
        const ids = new Set(list.map((t) => t.groupId));
        // 已经整组收在一起就直接折叠，别每次重复按键都新建一个组
        const existing = ids.size === 1 ? [...ids][0] ?? NONE : NONE;
        const groupId = existing !== NONE
            ? existing
            : await chrome.tabs.group({ tabIds: tabIds, createProperties: { windowId } });
        await chrome.tabGroups.update(groupId, { collapsed: true, title: host });
        // 组挪到标签栏最前面，后面的标签依次后移
        try {
            await chrome.tabGroups.move(groupId, { index: 0 });
        }
        catch { /* 已经是最前 */ }
        groups.set(windowId, groupId);
        groupedTabIds.push(...tabIds);
    }
    const paused = await pauseTabs(groupedTabIds);
    // 每个被折叠的窗口都要切走，否则那个窗口的活动标签还藏在折叠组里
    const switched = [];
    const info = [];
    for (const [windowId, groupId] of groups) {
        const s = await switchAway(windowId, groupId);
        if (s)
            switched.push({ windowId, ...s });
        const group = await chrome.tabGroups.get(groupId);
        const inGroup = (await chrome.tabs.query({ windowId })).filter((t) => t.groupId === groupId);
        info.push({
            windowId,
            groupId,
            collapsed: group.collapsed,
            firstIndex: inGroup.length ? Math.min(...inGroup.map((t) => t.index)) : null,
        });
    }
    return { ok: true, host, mode: 'collapse', count: groupedTabIds.length, windows: groups.size, groups: info, paused, switched };
};
// 记住被收起的组（只存 session，浏览器重启就清空）
const rememberClosed = async (entry) => {
    const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] });
    const raw = o[CLOSED_KEY];
    const list = Array.isArray(raw) ? raw : [];
    list.unshift(entry);
    await chrome.storage.session.set({ [CLOSED_KEY]: list.slice(0, 10) });
};
// 关闭整组：记录 URL -> 关掉标签 -> 把同一个位置上的标签设为活动
const closeGroup = async (host, byWindow) => {
    let closed = 0;
    const switched = [];
    for (const [windowId, list] of byWindow) {
        const record = list
            .map((t) => ({ url: t.url ?? '', title: t.title, index: t.index }))
            .filter((t) => t.url.length > 0);
        const tabIds = list.map((t) => t.id).filter((id) => id !== undefined);
        if (!record.length || !tabIds.length)
            continue;
        const firstIndex = Math.min(...record.map((t) => t.index));
        await rememberClosed({ host, windowId, at: Date.now(), tabs: record });
        await chrome.tabs.remove(tabIds);
        closed += tabIds.length;
        const after = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
        const target = after.find((t) => t.index >= firstIndex) ?? after[after.length - 1];
        if (target && target.id !== undefined) {
            await chrome.tabs.update(target.id, { active: true });
            switched.push({ windowId, id: target.id, url: target.url, created: false, ok: true });
        }
        else {
            const created = await chrome.tabs.create({ windowId, active: true });
            switched.push({ windowId, id: created.id ?? -1, url: created.pendingUrl ?? created.url, created: true, ok: true });
        }
    }
    return { ok: true, host, mode: 'close', closed, windows: byWindow.size, switched };
};
// 恢复最近一次收起的那一组
const restoreLast = async () => {
    const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] });
    const raw = o[CLOSED_KEY];
    const list = Array.isArray(raw) ? [...raw] : [];
    const entry = list.shift();
    if (!entry)
        return { ok: false, error: 'nothing-to-restore' };
    await chrome.storage.session.set({ [CLOSED_KEY]: list });
    let windowId = entry.windowId;
    try {
        await chrome.windows.get(windowId);
    }
    catch {
        windowId = undefined;
    }
    const ids = [];
    for (const t of entry.tabs) {
        try {
            const created = await chrome.tabs.create({ url: t.url, windowId, active: false });
            if (created.id !== undefined)
                ids.push(created.id);
        }
        catch { /* 单个失败不影响其余 */ }
    }
    let groupId = null;
    const firstId = ids[0];
    if (ids.length > 1 && firstId !== undefined) {
        const wid = windowId ?? (await chrome.tabs.get(firstId)).windowId;
        const gid = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId: wid } });
        await chrome.tabGroups.update(gid, { title: entry.host });
        groupId = gid;
    }
    return { ok: true, host: entry.host, restored: ids.length, groupId };
};
const collectByWindow = async (host) => {
    const tabs = await chrome.tabs.query({});
    const byWindow = new Map();
    for (const t of tabs) {
        if (t.pinned)
            continue; // 固定标签不参与收起
        if (!sameSite(hostOf(t.url), host))
            continue;
        const bucket = byWindow.get(t.windowId);
        if (bucket)
            bucket.push(t);
        else
            byWindow.set(t.windowId, [t]);
    }
    return byWindow;
};
// 兜底：只管 Chrome 长按 Esc 计时（1.5 秒）到点的那一小段：1.3 秒时还全屏、1.9 秒时不全屏了，
// 才恢复。用户在这之前或之后自己退出全屏，不会被拉回去。根因在 content.ts（三连 Esc 改为松开时触发）。
const FULLSCREEN_STILL_MS = 1300;
const FULLSCREEN_GUARD_MS = 1900;
const guardFullscreen = async (windowIds) => {
    const before = [];
    for (const id of windowIds) {
        try {
            if ((await chrome.windows.get(id)).state === 'fullscreen')
                before.push(id);
        }
        catch { /* 已关闭 */ }
    }
    if (!before.length)
        return;
    const still = [];
    setTimeout(() => {
        void (async () => {
            for (const id of before) {
                try {
                    if ((await chrome.windows.get(id)).state === 'fullscreen')
                        still.push(id);
                }
                catch { /* 已关闭 */ }
            }
        })();
    }, FULLSCREEN_STILL_MS);
    setTimeout(() => {
        void (async () => {
            for (const id of still) {
                try {
                    const w = await chrome.windows.get(id);
                    if (w.state !== 'fullscreen')
                        await chrome.windows.update(id, { state: 'fullscreen' });
                }
                catch { /* 窗口已关闭 */ }
            }
        })();
    }, FULLSCREEN_GUARD_MS);
};
const handleCollapse = async (host) => {
    const settings = await getSettings();
    if (settings.escScope === 'list' && !inList(host, settings.hosts)) {
        return { ok: false, error: 'host-not-listed', host };
    }
    const byWindow = await collectByWindow(host);
    if (!byWindow.size)
        return { ok: true, host, mode: settings.mode, count: 0 };
    await guardFullscreen([...byWindow.keys()]);
    return settings.mode === 'collapse' ? collapseGroup(host, byWindow) : closeGroup(host, byWindow);
};
/* ================= 全局暂停 / 恢复 ================= */
// 用户自己把被记下的媒体放起来、持续播放这么久，就算用户接手，恢复时不再碰它
const TAKEOVER_MS = 1000;
const getPause = async () => {
    const o = await chrome.storage.session.get(PAUSE_KEY);
    return parsePause(o[PAUSE_KEY]);
};
// 在每个 http(s) 标签的所有 frame（含跨域 iframe）的 MAIN world 里跑 wsMediaSweep
const sweepAll = async (action, token) => {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    const counts = await Promise.all(tabs.map(async (t) => {
        if (t.id === undefined || t.discarded)
            return 0;
        try {
            const frames = await chrome.scripting.executeScript({
                target: { tabId: t.id, allFrames: true },
                world: 'MAIN',
                func: wsMediaSweep,
                args: [action, token, TAKEOVER_MS],
            });
            return frames.reduce((n, f) => n + (typeof f.result === 'number' ? f.result : 0), 0);
        }
        catch {
            return 0; // 错误页、正在卸载的标签拿不到执行环境
        }
    }));
    return counts.reduce((a, b) => a + b, 0);
};
// 两次切换不能交错：三连空格和 popup 按钮可能几乎同时到
let pauseChain = Promise.resolve();
const togglePause = () => {
    const run = pauseChain.then(async () => {
        const cur = await getPause();
        if (!cur.paused) {
            const token = crypto.randomUUID();
            // 先落盘再暂停：中途 service worker 被回收，恢复时也还认得这个 token
            await chrome.storage.session.set({ [PAUSE_KEY]: { paused: true, token, at: Date.now(), count: 0 } });
            const count = await sweepAll('pause', token);
            await chrome.storage.session.set({ [PAUSE_KEY]: { paused: true, token, at: Date.now(), count } });
            return { ok: true, paused: true, count };
        }
        const count = await sweepAll('resume', cur.token);
        await chrome.storage.session.set({ [PAUSE_KEY]: { paused: false, token: '', at: Date.now(), count } });
        return { ok: true, paused: false, count };
    });
    pauseChain = run.catch(() => undefined);
    return run;
};
/* ================= 按标签页定位的空间音频 ================= */
// 上一次发给每个标签的方位；-1 表示「已关掉（on: false）」，没记过就是 undefined。
// 只在内存里：service worker 被回收后是空的，下一次重算会给所有标签补一遍，不会留下旧方位。
const PLACE_OFF = -1;
const lastPlaced = new Map();
const sendPlace = async (tabId, on, az) => {
    const message = { type: 'ws-place', on, az, el: 0 };
    try {
        await chrome.tabs.sendMessage(tabId, message);
        return true;
    }
    catch {
        return false; // chrome:// 这类没有内容脚本的标签
    }
};
// 正在发声的标签，按标签 index 排序（同一组标签每次算出的方位一致）；跨窗口时 index 相同的按窗口排
const audibleTabs = async () => {
    const tabs = await chrome.tabs.query({ audible: true });
    return tabs
        .filter((t) => t.id !== undefined && !t.discarded)
        .sort((a, b) => (a.index - b.index) || (a.windowId - b.windowId));
};
// 要不要真的插 panner：只有两路以上同时在发声才值得。只发声一路时它本来就在正前，
// 过一遍 HRTF 只会把立体声磨成单声道、还改音色，什么也没换来，不如让它直连。
const spatialise = (settings, audibleCount) => settings.spatial && audibleCount >= 2;
// 按当前的可听集合重算方位，只给方位变了的标签发一条 ws-place。
const syncSpatial = async () => {
    const [settings, audible, all] = await Promise.all([getSettings(), audibleTabs(), chrome.tabs.query({})]);
    const on = spatialise(settings, audible.length);
    const azimuths = on ? spatialAzimuths(audible.length) : [];
    const want = new Map();
    audible.forEach((t, i) => { if (t.id !== undefined)
        want.set(t.id, azimuths[i] ?? 0); });
    let sent = 0;
    await Promise.all(all.map(async (t) => {
        const id = t.id;
        if (id === undefined || t.discarded)
            return;
        const target = on ? want.get(id) : undefined;
        const prev = lastPlaced.get(id);
        if (target === undefined ? prev === PLACE_OFF : prev === target)
            return; // 没变化
        const ok = await sendPlace(id, target !== undefined, target ?? 0);
        lastPlaced.set(id, target ?? PLACE_OFF);
        if (ok)
            sent++;
    }));
    return sent;
};
// content script 启动时来问自己的方位。不走 lastPlaced：标签刷新前后 id 不变，
// 页面里的音频图却是全新的，必须每次都按当前的可听集合算一条发回去。
const handleSpatialHello = async (tabId) => {
    const [settings, audible] = await Promise.all([getSettings(), audibleTabs()]);
    const at = audible.findIndex((t) => t.id === tabId);
    // 设置里关掉、或只有这一路在发声时一律 on: false：这个标签回到直连
    const on = spatialise(settings, audible.length) && at >= 0;
    const az = on ? spatialAzimuths(audible.length)[at] ?? 0 : 0;
    lastPlaced.set(tabId, on ? az : PLACE_OFF);
    await sendPlace(tabId, on, az);
    // 新标签页顺手拿一帧最新的头部姿态，不用等下一帧原生数据
    const pose = poseEnabled && latestPose ? { q: [...latestPose.q], t: latestPose.t } : null;
    return { ok: true, on, az, pose };
};
/* ================= 头部追踪（Native Messaging） =================
   host 与扩展之间是 Chrome 的 Native Messaging：两端都是 4 字节小端长度 + UTF-8 JSON。
   connectNative 把 host 的帧去掉长度头后作为对象交给 onMessage，所以扩展侧看到的是已经切好的对象；
   真正需要处理跨 chunk 切帧的是 host 读 stdin 的那一侧（tools/sim-pose.mjs 的 createFrameParser，
   test/unit.mjs 里逐字节喂给它验证过）。这里做的是逐帧校验与广播。
   host 不在是默认状态：只有设置打开才连接，失败静默退避，不写日志。 */
const NATIVE_HOST = 'com.whitedsepulchre.spatial_probe';
// 1s -> 5s -> 30s -> 5min，之后保持 5min
const POSE_RETRY_MS = [1000, 5000, 30000, 300000];
let posePort = null;
let poseEnabled = false;
let poseRetry = 0;
let poseTimer = null;
let latestPose = null;
// 广播用的标签 id 缓存：25–60 帧/秒不适合每帧都查一次 tabs
let poseTabs = [];
const refreshPoseTabs = async () => {
    try {
        const ids = [];
        for (const t of await chrome.tabs.query({})) {
            if (t.id !== undefined && !t.discarded)
                ids.push(t.id);
        }
        poseTabs = ids;
    }
    catch {
        poseTabs = [];
    }
};
const poseFromHost = (raw) => {
    if (typeof raw !== 'object' || raw === null)
        return null;
    const m = raw;
    if (!Array.isArray(m.q) || m.q.length !== 4)
        return null;
    const q = m.q;
    if (!q.every((v) => typeof v === 'number' && Number.isFinite(v)))
        return null;
    if (typeof m.t !== 'number' || !Number.isFinite(m.t))
        return null;
    return { q: [...q], t: m.t };
};
const postPose = (message) => {
    for (const id of poseTabs) {
        // 没有内容脚本的标签（chrome://、扩展页）会 reject，静默跳过
        chrome.tabs.sendMessage(id, message).catch(() => undefined);
    }
};
const broadcastPose = (pose) => {
    latestPose = pose;
    postPose({ type: 'ws-pose', q: [...pose.q], t: pose.t });
};
const broadcastReset = () => {
    latestPose = null;
    const message = { type: 'ws-pose', q: null, t: 0 };
    // 先按缓存发一遍，再刷新一次列表补上刚打开的标签
    postPose(message);
    void refreshPoseTabs().then(() => postPose(message));
};
const stopPosePort = () => {
    if (poseTimer !== null) {
        clearTimeout(poseTimer);
        poseTimer = null;
    }
    const p = posePort;
    posePort = null;
    if (p) {
        try {
            p.disconnect();
        }
        catch { /* 已经断开 */ }
    }
};
const schedulePoseRetry = () => {
    if (!poseEnabled || poseTimer !== null)
        return;
    const delay = POSE_RETRY_MS[Math.min(poseRetry, POSE_RETRY_MS.length - 1)] ?? 300000;
    poseRetry++;
    poseTimer = setTimeout(() => {
        poseTimer = null;
        connectPose();
    }, delay);
};
const connectPose = () => {
    if (!poseEnabled || posePort)
        return;
    let port;
    try {
        port = chrome.runtime.connectNative(NATIVE_HOST);
    }
    catch {
        schedulePoseRetry();
        return;
    }
    posePort = port;
    port.onMessage.addListener((raw) => {
        const pose = poseFromHost(raw);
        if (!pose)
            return;
        poseRetry = 0; // 真的收到帧才算连上，重置退避
        broadcastPose(pose);
    });
    port.onDisconnect.addListener(() => {
        // 读一次 lastError，避免 Chrome 当成未处理的错误；host 不在就安静重连
        void chrome.runtime.lastError;
        if (posePort === port)
            posePort = null;
        if (poseEnabled)
            schedulePoseRetry();
    });
};
const setHeadTracking = (on) => {
    if (on === poseEnabled) {
        if (on && !posePort)
            connectPose();
        return;
    }
    poseEnabled = on;
    if (on) {
        poseRetry = 0;
        void refreshPoseTabs();
        connectPose();
    }
    else {
        stopPosePort();
        broadcastReset();
    }
};
const syncHeadTrackingSetting = async () => {
    const s = await getSettings();
    setHeadTracking(s.headTracking);
};
void refreshPoseTabs();
void syncHeadTrackingSetting();
/* ================= 工具栏图标 ================= */
const ICON_TITLE = {
    normal: 'whited sepulchre',
    listed: 'whited sepulchre · 当前域名在列表中',
    muted: 'whited sepulchre · 全局暂停中',
};
const iconPaths = (state) => ({
    16: `icons/${state}-16.png`,
    32: `icons/${state}-32.png`,
    48: `icons/${state}-48.png`,
    128: `icons/${state}-128.png`,
});
// 每个窗口的活动标签按自己的域名设图标；全局（无 tabId）图标只跟暂停状态走，
// 这样暂停期间新开的标签在第一次刷新之前也是静音样式
// 最近一次给每个标签设的图标状态（-1 是全局图标），排查和 smoke 测试用
const iconLog = new Map();
const refreshIcons = async () => {
    const [{ hosts }, pause] = await Promise.all([getSettings(), getPause()]);
    const base = pause.paused ? 'muted' : 'normal';
    iconLog.clear();
    iconLog.set(-1, base);
    const jobs = [
        chrome.action.setIcon({ path: iconPaths(base) }),
        chrome.action.setTitle({ title: ICON_TITLE[base] }),
    ];
    for (const t of await chrome.tabs.query({ active: true })) {
        if (t.id === undefined)
            continue;
        const host = pageHost(t.url ?? t.pendingUrl);
        const state = iconState(pause.paused, host !== null && inList(host, hosts));
        iconLog.set(t.id, state);
        jobs.push(chrome.action.setIcon({ tabId: t.id, path: iconPaths(state) }));
        jobs.push(chrome.action.setTitle({ tabId: t.id, title: ICON_TITLE[state] }));
    }
    await Promise.allSettled(jobs);
};
// 一串事件常常挨着来（切窗口 = 失焦 + 得焦 + 激活），合并成一次刷新
let iconTimer = null;
const scheduleIcons = () => {
    if (iconTimer !== null)
        clearTimeout(iconTimer);
    iconTimer = setTimeout(() => { iconTimer = null; void refreshIcons(); }, 30);
};
/* ================= 列表：加入 / 移出当前域名 ================= */
const handleList = async (action, rawHost) => {
    const host = normalizeHostLine(rawHost);
    if (!HOST_RE.test(host))
        return { ok: false, error: 'bad-host', host };
    const s = await getSettings();
    const hosts = action === 'add' ? addHost(s.hosts, host) : removeHost(s.hosts, host);
    await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, hosts } });
    await refreshIcons();
    return { ok: true, host, listed: inList(host, hosts) };
};
chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (typeof message !== 'object' || message === null)
        return;
    const msg = message;
    const host = typeof msg.host === 'string' ? msg.host.replace(/^www\./, '') : '';
    let run = null;
    if (msg.type === 'collapse')
        run = handleCollapse(host);
    else if (msg.type === 'restore')
        run = restoreLast();
    else if (msg.type === 'pause-toggle')
        run = togglePause();
    else if (msg.type === 'list-add')
        run = handleList('add', host);
    else if (msg.type === 'list-remove')
        run = handleList('remove', host);
    else if (msg.type === 'spatial-hello') {
        // 谁发的就回谁的方位：sender.tab 只有内容脚本发来的消息才有
        const tabId = sender.tab?.id;
        run = tabId === undefined
            ? Promise.resolve({ ok: false, on: false, az: 0, error: 'no-tab' })
            : handleSpatialHello(tabId);
    }
    if (!run)
        return;
    run.then((res) => reply(res), (err) => reply({ ok: false, error: String(err?.message ?? err) }));
    return true; // 异步回复
});
chrome.runtime.onInstalled.addListener((details) => {
    void (async () => {
        if (details.reason === 'install') {
            try {
                await seedSettings();
            }
            catch { /* sync 不可用时退回默认值 */ }
        }
        await syncPatchScript();
        await refreshIcons();
    })().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => { void syncPatchScript(); scheduleIcons(); void syncHeadTrackingSetting(); });
chrome.storage.onChanged.addListener((changes, area) => {
    // 设置里的空间音频开关改了要立刻生效
    if (area === 'sync' && SETTINGS_KEY in changes) {
        void syncPatchScript();
        scheduleIcons();
        void syncSpatial();
        // 头部追踪：打开才连 host；关掉立刻断开并让所有页面把 listener 复位
        setHeadTracking(parseSettings(changes[SETTINGS_KEY]?.newValue).headTracking);
    }
    if (area === 'session' && PAUSE_KEY in changes)
        scheduleIcons();
});
chrome.tabs.onCreated.addListener(() => { void refreshPoseTabs(); });
chrome.tabs.onActivated.addListener(scheduleIcons);
chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.url !== undefined || info.status === 'loading') {
        scheduleIcons();
        void refreshPoseTabs();
    }
    if (info.audible !== undefined)
        void syncSpatial();
});
// 关掉的标签要腾出它的位置，也让剩下的标签重排一次
chrome.tabs.onRemoved.addListener((tabId) => {
    lastPlaced.delete(tabId);
    void refreshPoseTabs();
    void syncSpatial();
});
chrome.windows.onFocusChanged.addListener(scheduleIcons);
// service worker 每次被唤醒都对一遍图标（重启后 tab 级图标可能已丢）
scheduleIcons();
