"use strict";
// 三连空格：全局暂停 / 恢复。每个 frame 都注入（含跨域 iframe），
// 焦点落在嵌入播放器里时按空格也能触发。只观察，不拦默认行为。
(() => {
    const MAX_GAP = 600; // 与三连 Esc 相同
    let hits = 0;
    let last = 0;
    let dead = false;
    // 在可编辑元素里打字不算：input / textarea / select / contenteditable（含 shadow DOM 里的）
    const editable = (e) => {
        const t = e.composedPath()[0];
        if (!(t instanceof Element))
            return false;
        if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement)
            return true;
        return t instanceof HTMLElement && t.isContentEditable;
    };
    addEventListener('keydown', (e) => {
        if (dead || e.key !== ' ' || e.repeat || e.isComposing)
            return;
        if (e.ctrlKey || e.metaKey || e.altKey || editable(e)) {
            hits = 0;
            return;
        }
        const now = Date.now();
        hits = now - last < MAX_GAP ? hits + 1 : 1;
        last = now;
        if (hits < 3)
            return;
        hits = 0;
        try {
            chrome.runtime.sendMessage({ type: 'pause-toggle' }, (res) => {
                const err = chrome.runtime.lastError;
                if (window.top === window) {
                    document.documentElement.dataset.wsPause = JSON.stringify(res === undefined ? { ok: false, error: err ? err.message : 'no-response' } : res);
                }
            });
        }
        catch {
            dead = true; // 扩展被重新加载，旧脚本的通道已失效
        }
    }, true);
})();
