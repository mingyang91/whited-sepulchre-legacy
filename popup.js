"use strict";
(() => {
    const CLOSED_KEY = 'tc.closed';
    const el = (id) => {
        const node = document.getElementById(id);
        if (!node)
            throw new Error(`缺少 #${id}`);
        return node;
    };
    const msg = el('msg');
    const show = (text, ok) => {
        msg.textContent = text;
        msg.style.color = ok ? '#7c7' : '#e66';
    };
    const send = async (message) => {
        try {
            return await chrome.runtime.sendMessage(message);
        }
        catch {
            return undefined;
        }
    };
    const readSettings = async () => {
        const o = await chrome.storage.sync.get({ [SETTINGS_KEY]: DEFAULTS });
        return parseSettings(o[SETTINGS_KEY]);
    };
    // 文本框上次由程序填入的内容：用户改过没保存时，加入 / 移除按钮不覆盖它
    let filled = '';
    const fillHosts = (hosts) => {
        const box = el('hosts');
        if (box.value !== filled)
            return;
        box.value = filled = hosts.join('\n');
    };
    const spatial = el('spatial');
    const headTracking = el('headTracking');
    const fillForm = (s) => {
        el('hosts').value = filled = s.hosts.join('\n');
        spatial.checked = s.spatial;
        headTracking.checked = s.headTracking;
        const scope = document.querySelector(`input[name="scope"][value="${s.escScope === 'list' ? 'list' : 'current'}"]`);
        if (scope)
            scope.checked = true;
        const mode = document.querySelector(`input[name="mode"][value="${s.mode === 'collapse' ? 'collapse' : 'close'}"]`);
        if (mode)
            mode.checked = true;
    };
    /* ---------- 空间音频开关 ---------- */
    // 勾上 / 取消立刻写进 storage：后台的 storage.onChanged 会重算并重发方位，不用等「保存」
    spatial.onchange = async () => {
        const s = await readSettings();
        await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, spatial: spatial.checked } });
        show(spatial.checked ? '空间音频已开启' : '空间音频已关闭', true);
    };
    /* ---------- 头部追踪开关 ---------- */
    // 勾上 / 取消立刻写进 storage：后台据此连 / 断 native host，取消时还会广播复位
    headTracking.onchange = async () => {
        const s = await readSettings();
        await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, headTracking: headTracking.checked } });
        show(headTracking.checked ? '头部追踪已开启（需要本机程序）' : '头部追踪已关闭', true);
    };
    /* ---------- 全局暂停 ---------- */
    const pauseState = el('pauseState');
    const pauseBtn = el('pauseToggle');
    const paintPause = (p) => {
        pauseState.classList.toggle('on', p.paused);
        pauseState.textContent = p.paused ? `暂停中 · 记下 ${p.count} 个媒体` : '未暂停';
        pauseBtn.textContent = p.paused ? '恢复' : '全部暂停';
    };
    const refreshPause = async () => {
        const o = await chrome.storage.session.get(PAUSE_KEY);
        paintPause(parsePause(o[PAUSE_KEY]));
    };
    pauseBtn.onclick = async () => {
        pauseBtn.disabled = true;
        const res = await send({ type: 'pause-toggle' });
        pauseBtn.disabled = false;
        if (res && res.ok)
            show(res.paused ? `已暂停 ${res.count} 个媒体` : `已恢复 ${res.count} 个媒体`, true);
        else
            show(`切换失败：${res?.error ?? 'no-response'}`, false);
        await refreshPause();
    };
    /* ---------- 当前页面的域名 ---------- */
    let currentHost = null;
    const paintSite = (hosts) => {
        const box = el('site');
        const add = el('siteAdd');
        const remove = el('siteRemove');
        const state = el('siteState');
        if (currentHost === null || !HOST_RE.test(currentHost)) {
            box.hidden = true;
            return;
        }
        box.hidden = false;
        const entry = listEntry(currentHost, hosts);
        const listed = entry !== null;
        // 子域名靠上级条目命中时写明是哪一条，移除按钮移除的也是这一条
        const via = entry !== null && listKey(entry) !== currentHost ? `（${listKey(entry)}）` : '';
        state.textContent = listed ? `${currentHost} · 已在列表中${via}` : currentHost;
        remove.textContent = via ? `移除 ${listKey(entry ?? '')}` : '移除';
        add.hidden = listed;
        add.textContent = `把 ${currentHost} 加入列表`;
        remove.hidden = !listed;
    };
    const editList = async (type) => {
        if (currentHost === null)
            return;
        const res = await send({ type, host: currentHost });
        if (!res || !res.ok) {
            show(`操作失败：${res?.error ?? 'no-response'}`, false);
            return;
        }
        show(res.listed ? `已加入 ${res.host ?? ''}` : `已移除 ${res.host ?? ''}`, true);
        const s = await readSettings();
        fillHosts(s.hosts);
        paintSite(s.hosts);
    };
    el('siteAdd').onclick = () => { void editList('list-add'); };
    el('siteRemove').onclick = () => { void editList('list-remove'); };
    /* ---------- 恢复上次收起 ---------- */
    const refreshRestore = async () => {
        const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] });
        const raw = o[CLOSED_KEY];
        const list = Array.isArray(raw) ? raw : [];
        const btn = el('restore');
        const last = list[0];
        if (!last) {
            btn.disabled = true;
            btn.textContent = '没有可恢复的组';
            return;
        }
        btn.disabled = false;
        btn.textContent = `恢复上次收起（${last.tabs.length} 个标签）`;
    };
    void (async () => {
        const [s, tabs] = await Promise.all([
            readSettings(),
            chrome.tabs.query({ active: true, currentWindow: true }),
        ]);
        fillForm(s);
        const tab = tabs[0];
        currentHost = pageHost(tab?.url ?? tab?.pendingUrl);
        paintSite(s.hosts);
    })();
    void refreshPause();
    void refreshRestore();
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'session' && PAUSE_KEY in changes)
            void refreshPause();
        // 别的窗口 / 别处改了设置：跟上开关的状态，别显示成相反的
        if (area === 'sync' && SETTINGS_KEY in changes) {
            const s = parseSettings(changes[SETTINGS_KEY]?.newValue);
            spatial.checked = s.spatial;
            headTracking.checked = s.headTracking;
        }
    });
    el('save').onclick = async () => {
        const hosts = [...new Set(el('hosts').value.split(/[\s,]+/).map(normalizeHostLine).filter(Boolean))];
        const bad = hosts.filter((h) => !HOST_RE.test(h));
        if (bad.length) {
            show(`无效域名：${bad.join(', ')}`, false);
            return;
        }
        const scope = document.querySelector('input[name="scope"]:checked');
        const mode = document.querySelector('input[name="mode"]:checked');
        await chrome.storage.sync.set({
            [SETTINGS_KEY]: parseSettings({
                hosts,
                escScope: scope ? scope.value : 'current',
                mode: mode ? mode.value : 'close',
                // 不带上它们的话，「保存」会把这两个开关按默认值（空间音频开、头部追踪关）重置
                spatial: spatial.checked,
                headTracking: headTracking.checked,
            }),
        });
        filled = el('hosts').value;
        show(`已保存 · ${hosts.length} 个域名`, true);
        paintSite(hosts);
    };
    el('restore').onclick = async () => {
        const res = await send({ type: 'restore' });
        if (res && res.ok)
            show(`已恢复 ${res.restored ?? 0} 个标签 · ${res.host ?? ''}`, true);
        else
            show(`恢复失败：${res?.error ?? 'unknown'}`, false);
        await refreshRestore();
    };
})();
