(() => {
  const KEY = 'tc.settings';
  const CLOSED_KEY = 'tc.closed';
  const DEFAULTS: Settings = { hosts: ['pornhub.com', 'missav.ws'], escScope: 'current', mode: 'close' };
  const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

  const el = <T extends HTMLElement>(id: string): T => {
    const node = document.getElementById(id);
    if (!node) throw new Error(`缺少 #${id}`);
    return node as T;
  };

  const msg = el<HTMLElement>('msg');

  const show = (text: string, ok: boolean): void => {
    msg.textContent = text;
    msg.style.color = ok ? '#7c7' : '#e66';
  };

  const normalize = (line: string): string => line.trim()
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/^www\./i, '')
    .toLowerCase();

  const refreshRestore = async (): Promise<void> => {
    const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] });
    const raw: unknown = o[CLOSED_KEY];
    const list = Array.isArray(raw) ? (raw as ClosedEntry[]) : [];
    const btn = el<HTMLButtonElement>('restore');
    const last = list[0];
    if (!last) {
      btn.disabled = true;
      btn.textContent = '没有可恢复的组';
      return;
    }
    btn.disabled = false;
    btn.textContent = `恢复上次收起（${last.tabs.length} 个标签）`;
  };

  chrome.storage.sync.get({ [KEY]: DEFAULTS }).then((o) => {
    const raw = o[KEY] as Partial<Settings> | undefined;
    const s: Settings = { ...DEFAULTS, ...(raw ?? {}) };
    el<HTMLTextAreaElement>('hosts').value = s.hosts.join('\n');
    const scope = document.querySelector<HTMLInputElement>(
      `input[name="scope"][value="${s.escScope === 'list' ? 'list' : 'current'}"]`);
    if (scope) scope.checked = true;
    const mode = document.querySelector<HTMLInputElement>(
      `input[name="mode"][value="${s.mode === 'collapse' ? 'collapse' : 'close'}"]`);
    if (mode) mode.checked = true;
  });

  void refreshRestore();

  el<HTMLButtonElement>('save').onclick = async () => {
    const hosts = [...new Set(
      el<HTMLTextAreaElement>('hosts').value.split(/[\s,]+/).map(normalize).filter(Boolean))];
    const bad = hosts.filter((h) => !HOST_RE.test(h));
    if (bad.length) {
      show(`无效域名：${bad.join(', ')}`, false);
      return;
    }
    const scope = document.querySelector<HTMLInputElement>('input[name="scope"]:checked');
    const mode = document.querySelector<HTMLInputElement>('input[name="mode"]:checked');
    await chrome.storage.sync.set({
      [KEY]: {
        hosts,
        escScope: scope ? scope.value : 'current',
        mode: mode ? mode.value : 'close',
      },
    });
    show(`已保存 · ${hosts.length} 个域名`, true);
  };

  el<HTMLButtonElement>('restore').onclick = async () => {
    const res = await chrome.runtime.sendMessage({ type: 'restore' }) as
      { ok?: boolean; restored?: number; host?: string; error?: string } | undefined;
    if (res && res.ok) show(`已恢复 ${res.restored ?? 0} 个标签 · ${res.host ?? ''}`, true);
    else show(`恢复失败：${res?.error ?? 'unknown'}`, false);
    await refreshRestore();
  };
})();
