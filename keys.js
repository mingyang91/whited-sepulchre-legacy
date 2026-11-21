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
    // 第三下空格不交给页面：否则播放器会在暂停扫描之前自己再切一次，把正在播的视频停掉，
    // 这个视频就不在“被本功能暂停”的记录里，恢复时也不会被放起来。
    // 前两下照常交给页面（播放器会停一下再播），第三下连同它的 keypress / keyup 一起吞掉。
    let swallowUp = false;
    const swallow = (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
    };
    for (const type of ['keypress', 'keyup']) {
        addEventListener(type, (e) => {
            if (!swallowUp || e.key !== ' ')
                return;
            if (type === 'keyup')
                swallowUp = false;
            swallow(e);
        }, true);
    }
    addEventListener('keydown', (e) => {
        if (dead)
            return;
        if (e.key !== ' ') {
            hits = 0;
            return;
        } // 中间夹了别的键就不算连按
        if (e.repeat || e.isComposing)
            return;
        if (e.ctrlKey || e.metaKey || e.altKey || editable(e)) {
            hits = 0;
            return;
        }
        const now = Date.now();
        hits = now - last <= MAX_GAP ? hits + 1 : 1;
        last = now;
        if (hits < 3)
            return;
        hits = 0;
        swallow(e);
        swallowUp = true;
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
