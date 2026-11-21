"use strict";
const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;
const SETTINGS_KEY = 'tc.settings';
const CLOSED_KEY = 'tc.closed';
const DEFAULTS = { hosts: ['pornhub.com', 'missav.ws'], escScope: 'current', mode: 'close' };
const getSettings = async () => {
    const stored = await chrome.storage.sync.get({ [SETTINGS_KEY]: DEFAULTS });
    const raw = stored[SETTINGS_KEY];
    if (typeof raw !== 'object' || raw === null)
        return { ...DEFAULTS };
    const s = raw;
    return {
        hosts: Array.isArray(s.hosts) ? s.hosts.filter((h) => typeof h === 'string') : [...DEFAULTS.hosts],
        escScope: s.escScope === 'list' ? 'list' : 'current',
        mode: s.mode === 'collapse' ? 'collapse' : 'close',
    };
};
const hostOf = (url) => {
    if (!url)
        return null;
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    }
    catch {
        return null;
    }
};
const sameSite = (a, b) => a !== null && (a === b || a === `www.${b}` || `www.${a}` === b);
const inList = (host, hosts) => hosts.some((h) => sameSite(host, String(h).replace(/^www\./, '')));
// 站点补丁（离焦守卫 + 网页全屏）按设置里的域名动态注册，document_start 同步注入
const syncPatchScript = async () => {
    const { hosts } = await getSettings();
    const registered = await chrome.scripting.getRegisteredContentScripts();
    const ids = registered.map((s) => s.id).filter((id) => id === 'tc-patch');
    if (ids.length)
        await chrome.scripting.unregisterContentScripts({ ids });
    const valid = hosts
        .map((h) => String(h).trim().replace(/^www\./, ''))
        .filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h));
    if (!valid.length)
        return;
    await chrome.scripting.registerContentScripts([{
            id: 'tc-patch',
            matches: valid.map((h) => `*://*.${h}/*`),
            js: ['patch.js'],
            runAt: 'document_start',
            allFrames: false,
            world: 'MAIN',
            persistAcrossSessions: true,
        }]);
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
const handleCollapse = async (host) => {
    const settings = await getSettings();
    if (settings.escScope === 'list' && !inList(host, settings.hosts)) {
        return { ok: false, error: 'host-not-listed', host };
    }
    const byWindow = await collectByWindow(host);
    if (!byWindow.size)
        return { ok: true, host, mode: settings.mode, count: 0 };
    return settings.mode === 'collapse' ? collapseGroup(host, byWindow) : closeGroup(host, byWindow);
};
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (typeof message !== 'object' || message === null)
        return;
    const msg = message;
    const host = typeof msg.host === 'string' ? msg.host.replace(/^www\./, '') : '';
    let run = null;
    if (msg.type === 'collapse')
        run = handleCollapse(host);
    else if (msg.type === 'restore')
        run = restoreLast();
    if (!run)
        return;
    run.then((res) => reply(res), (err) => reply({ ok: false, error: String(err?.message ?? err) }));
    return true; // 异步回复
});
chrome.runtime.onInstalled.addListener(() => { void syncPatchScript(); });
chrome.runtime.onStartup.addListener(() => { void syncPatchScript(); });
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && SETTINGS_KEY in changes)
        void syncPatchScript();
});
