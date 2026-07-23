import { h, inField, timeAgo, toast, viewKeys } from '@/components/dom';
import type { Store } from '@/components/store';
import { parseBackup, serializeBackup } from '@/lib/backup';
import { clearDebugLog, isDebugEnabled, readDebugLog, setDebugEnabled } from '@/lib/log';
import { allTags } from '@/lib/notes';
import { loadLastExport, saveLastExport } from '@/lib/storage';
import { DEFAULT_SETTINGS } from '@/lib/types';

const STALE_AFTER = 14 * 24 * 60 * 60 * 1000;

export function renderSettings(root: HTMLElement, store: Store): void {
  const { settings } = store.state;

  const authSelect = h(
    'select',
    { className: 'mono', style: 'width:100%;' },
    h('option', { value: 'apikey' }, 'OpenAI API key (pay per token)'),
    h('option', { value: 'codex' }, 'Codex CLI — use your ChatGPT subscription'),
  ) as HTMLSelectElement;
  authSelect.value = settings.authMode;

  const chatEnabled = h('input', {
    type: 'checkbox',
    checked: settings.chat.enabled,
  }) as HTMLInputElement;

  const key = h('input', {
    type: 'password',
    className: 'mono',
    value: settings.openaiKey,
    placeholder: 'sk-…',
    autocomplete: 'off',
  }) as HTMLInputElement;

  const modelList = h('datalist', { id: 'model-options' }) as HTMLDataListElement;
  const model = h('input', {
    className: 'mono',
    value: settings.model,
    placeholder: DEFAULT_SETTINGS.model,
    list: 'model-options',
    style: 'flex:1; min-width:0;',
  }) as HTMLInputElement;
  const modelHint = h(
    'span',
    { className: 'hint' },
    'Load models to pick from what your key can use, or type one. Small/cheap models work well for this.',
  ) as HTMLSpanElement;

  const fillModelList = (entries: { id: string; label?: string }[]) => {
    modelList.replaceChildren(...entries.map((e) => h('option', { value: e.id, label: e.label })));
  };

  const loadModels = h(
    'button',
    {
      className: 'btn ghost',
      onclick: async () => {
        const btn = loadModels as HTMLButtonElement;
        // Same busy-spinner language as every other async button in the app
        btn.classList.add('busy');
        try {
          if (authSelect.value === 'codex') {
            const models = await store.codexListModels();
            fillModelList(
              models.map((m) => ({
                id: m.slug,
                label: m.defaultEffort ? `${m.name} — default ${m.defaultEffort}` : m.name,
              })),
            );
            model.focus();
            toast(`${models.length} models available`);
          } else {
            const ids = await store.aiListModels();
            fillModelList(ids.map((id) => ({ id })));
            model.focus();
            toast(`${ids.length} models available`);
          }
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Could not load models', 'err');
        } finally {
          btn.classList.remove('busy');
        }
      },
    },
    'Load models',
  ) as HTMLButtonElement;

  const testCodex = h(
    'button',
    {
      className: 'btn ghost',
      onclick: async () => {
        const btn = testCodex as HTMLButtonElement;
        btn.classList.add('busy');
        try {
          await store.codexPing();
          toast('Codex bridge is working');
        } catch (err) {
          toast(err instanceof Error ? err.message : 'Codex bridge failed', 'err');
        } finally {
          btn.classList.remove('busy');
        }
      },
    },
    'Test Codex',
  ) as HTMLButtonElement;

  /* ---------- auth-mode fields (toggled by the picker above) ---------- */

  const keyField = h(
    'div',
    { className: 'field' },
    h('label', {}, 'OpenAI API key'),
    key,
    h(
      'span',
      { className: 'hint' },
      'Stored only in this browser (extension local storage). Used for Explain, Auto-fill, and Ask.',
    ),
  );

  const codexPathInput = h('input', {
    className: 'mono',
    value: settings.codexPath,
    placeholder: 'leave blank to auto-detect',
    autocomplete: 'off',
    style: 'width:100%;',
  }) as HTMLInputElement;

  const codexField = h(
    'div',
    { className: 'field' },
    h('label', {}, 'Codex CLI'),
    h(
      'div',
      { className: 'btnrow', style: 'align-items:center;' },
      testCodex,
      h('span', { className: 'hint' }, 'Runs on your machine via your ChatGPT subscription — no API key or per-token billing.'),
    ),
    h(
      'span',
      { className: 'hint' },
      'One-time setup: install the Codex CLI, run `codex login`, then `node native-host/install.mjs` (see the README). No API key is used in this mode.',
    ),
    h('label', { style: 'margin-top:8px;' }, 'Codex CLI path (advanced)'),
    codexPathInput,
    h(
      'span',
      { className: 'hint' },
      "Only needed if Test Codex says it can't find codex. Auto-detection tries PATH first, then your login shell (covers nvm/asdf-managed installs) — this overrides both. Browsers can't show a real file-path picker, so paste the output of running `which codex` yourself.",
    ),
  );

  const applyMode = (mode: string) => {
    const codex = mode === 'codex';
    keyField.style.display = codex ? 'none' : '';
    codexField.style.display = codex ? '' : 'none';
    modelHint.textContent = codex
      ? 'Load models to pick from what your Codex CLI reports, or type a model slug.'
      : 'Load models to pick from what your key can use, or type one. Small/cheap models work well for this.';
  };
  authSelect.onchange = () => applyMode(authSelect.value);

  /* ---------- backup ---------- */

  const lastExportLine = h('span', { className: 'hint' }) as HTMLSpanElement;
  const paintLastExport = (ts: number) => {
    const hasData = store.state.notes.length > 0;
    const stale = hasData && (ts === 0 || Date.now() - ts > STALE_AFTER);
    lastExportLine.textContent = ts === 0 ? 'Last export: never' : `Last export: ${timeAgo(ts)}`;
    lastExportLine.classList.toggle('stale', stale);
  };
  void loadLastExport().then(paintLastExport);

  const exportBackup = () => {
    const json = serializeBackup(store.state.notes, store.state.cards, Date.now());
    const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const a = h('a', {
      href: url,
      download: `linux-notes-backup-${new Date().toISOString().slice(0, 10)}.json`,
    }) as HTMLAnchorElement;
    a.click();
    URL.revokeObjectURL(url);
    const now = Date.now();
    void saveLastExport(now);
    paintLastExport(now);
    toast(`Exported ${store.state.notes.length} notes`);
  };

  const filePicker = h('input', {
    type: 'file',
    accept: '.json,application/json',
    style: 'display:none',
    onchange: async () => {
      const file = filePicker.files?.[0];
      filePicker.value = '';
      if (!file) return;
      try {
        const before = store.state.notes.length;
        const backup = parseBackup(await file.text());
        await store.importData(backup.notes, backup.cards);
        const added = store.state.notes.length - before;
        toast(added > 0 ? `Imported ${added} new notes` : 'Imported, nothing new to add');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Import failed', 'err');
      }
    },
  }) as HTMLInputElement;

  const view = h(
      'div',
      // data-hold: a background note write (e.g. tag rename) must not wipe an unsaved key
      { className: 'view', 'data-hold': '' },
      h('div', { className: 'seclabel' }, 'Settings'),
      h(
        'div',
        { className: 'field' },
        h('label', {}, 'AI backend'),
        authSelect,
        h('span', { className: 'hint' }, 'Use your own OpenAI API key, or route AI calls through the Codex CLI on your computer to use your ChatGPT subscription.'),
      ),
      keyField,
      codexField,
      h(
        'div',
        { className: 'field' },
        h('label', {}, 'Model'),
        h('div', { className: 'row', style: 'display:flex; gap:8px; align-items:stretch;' }, model, loadModels),
        modelList,
        modelHint,
      ),
      h(
        'div',
        { className: 'btnrow' },
        h(
          'button',
          {
            className: 'btn primary',
            onclick: async () => {
              try {
                await store.saveSettings({
                  authMode: authSelect.value === 'codex' ? 'codex' : 'apikey',
                  openaiKey: key.value.trim(),
                  model: model.value.trim() || DEFAULT_SETTINGS.model,
                  codexPath: codexPathInput.value.trim(),
                  chat: chatEnabled
                    ? { ...store.state.settings.chat, enabled: chatEnabled.checked }
                    : store.state.settings.chat,
                });
              } catch (err) {
                toast(err instanceof Error ? err.message : 'Could not save settings', 'err');
                return;
              }
              toast('Settings saved');
            },
          },
          'Save settings',
        ),
      ),
      h('div', { className: 'seclabel' }, 'Chat widget'),
      h(
        'label',
        { className: 'field', style: 'flex-direction:row; align-items:center; gap:8px;' },
        chatEnabled,
        h('span', {}, 'Show the Codex chat bubble on web pages'),
      ),
      h(
        'span',
        { className: 'hint' },
        'A draggable chat window, bottom-right of every page, that talks to your local Codex CLI (ChatGPT subscription). Needs Codex set up as above. Save to apply.',
      ),
      ...chatHiddenHostsSection(store),
      h('div', { className: 'seclabel' }, 'Data'),
      h(
        'div',
        { className: 'btnrow', style: 'align-items:center;' },
        h('button', { className: 'btn ghost', onclick: exportBackup }, 'Export backup'),
        h('button', { className: 'btn ghost', onclick: () => filePicker.click() }, 'Import backup'),
        filePicker,
        lastExportLine,
      ),
      h(
        'span',
        { className: 'hint' },
        'Backup is a JSON file with your notes and study progress. Your API key is not included. Import merges: nothing local is deleted, newer copies of a note win.',
      ),
      ...tagRenameSection(store),
      ...debugSection(),
  );
  root.append(view);
  applyMode(settings.authMode); // start with the right fields shown/hidden
  viewKeys(view, (e) => {
    if (e.key !== 'Escape') return;
    // First Esc leaves a field (protecting a half-typed key/tag); second exits
    if (inField(e)) (e.target as HTMLElement).blur();
    else store.go({ view: 'list' });
  });

  // Pre-fill the model picker when a key is already saved (API-key mode only;
  // listModels needs the API). Quiet on failure; the Load models button
  // surfaces errors when clicked deliberately.
  if (settings.authMode === 'apikey' && settings.openaiKey) {
    void store
      .aiListModels()
      .then((ids) => fillModelList(ids.map((id) => ({ id }))))
      .catch(() => {});
  }
}

/** Sites where the chat bubble is suppressed (added via "hide on this site"). */
function chatHiddenHostsSection(store: Store): (HTMLElement | null)[] {
  const hosts = store.state.settings.chat.hiddenHosts;
  if (hosts.length === 0) return [null];

  const list = h('div', { className: 'btnrow', style: 'flex-wrap:wrap; align-items:center;' });
  const paint = () => {
    const current = store.state.settings.chat.hiddenHosts;
    if (current.length === 0) {
      list.replaceChildren(h('span', { className: 'hint' }, 'No sites hidden.'));
      return;
    }
    list.replaceChildren(
      h('span', { className: 'hint' }, 'Hidden on:'),
      ...current.map((host) =>
        h(
          'button',
          {
            className: 'minitag',
            title: `Show the bubble on ${host} again`,
            onclick: async () => {
              const next = {
                ...store.state.settings,
                chat: {
                  ...store.state.settings.chat,
                  hiddenHosts: store.state.settings.chat.hiddenHosts.filter((x) => x !== host),
                },
              };
              try {
                await store.saveSettings(next);
              } catch (err) {
                toast(err instanceof Error ? err.message : 'Could not update', 'err');
                return;
              }
              paint();
              toast(`Bubble re-enabled on ${host}`);
            },
          },
          `${host} ✕`,
        ),
      ),
    );
  };
  paint();

  return [list];
}

/**
 * Debug logging: off by default. When on, background/content-script activity
 * (message dispatch, the native-messaging port lifecycle) is kept in a capped
 * ring buffer here, on top of always going to the console. The native host
 * (native-host/codex-bridge.mjs) is a separate process the browser can't show
 * logs for — it keeps its own file at ~/.cache/linux-notes/codex-bridge.log.
 */
function debugSection(): (HTMLElement | null)[] {
  const toggle = h('input', { type: 'checkbox' }) as HTMLInputElement;
  void isDebugEnabled().then((v) => {
    toggle.checked = v;
  });
  toggle.onchange = () => void setDebugEnabled(toggle.checked);

  const copyLog = h(
    'button',
    {
      className: 'btn ghost',
      onclick: async () => {
        const text = await readDebugLog();
        if (!text) {
          toast('Log is empty', 'err');
          return;
        }
        await navigator.clipboard.writeText(text);
        toast('Debug log copied to clipboard');
      },
    },
    'Copy debug log',
  );

  const clearLog = h(
    'button',
    {
      className: 'btn ghost',
      onclick: async () => {
        await clearDebugLog();
        toast('Debug log cleared');
      },
    },
    'Clear',
  );

  return [
    h('div', { className: 'seclabel' }, 'Debug'),
    h(
      'label',
      { className: 'field', style: 'flex-direction:row; align-items:center; gap:8px;' },
      toggle,
      h('span', {}, 'Debug logging'),
    ),
    h('div', { className: 'btnrow', style: 'align-items:center;' }, copyLog, clearLog),
    h(
      'span',
      { className: 'hint' },
      'Captures background and chat-widget activity to help track down "it just doesn\'t work" issues. Errors are always captured even when this is off. The Codex CLI bridge runs as a separate process outside the browser — its own trace is at ~/.cache/linux-notes/codex-bridge.log, written whenever this is on.',
    ),
  ];
}

/** Tag housekeeping: rename "net" to "networking" everywhere at once. */
function tagRenameSection(store: Store): (HTMLElement | null)[] {
  let tags = allTags(store.state.notes);
  if (tags.length === 0) return [null];

  const fromList = h('datalist', { id: 'tag-rename-options' }, ...tags.map((t) => h('option', { value: t })));
  const from = h('input', {
    placeholder: 'old tag',
    list: 'tag-rename-options',
    style: 'flex:1; min-width:0;',
  }) as HTMLInputElement;
  const to = h('input', { placeholder: 'new tag', style: 'flex:1; min-width:0;' }) as HTMLInputElement;

  const rename = async () => {
    const src = from.value.trim().toLowerCase().replace(/^#/, '');
    const dst = to.value.trim().toLowerCase().replace(/^#/, '');
    if (!src || !dst || src === dst) {
      toast('Enter an old and a new tag name', 'err');
      return;
    }
    if (!tags.includes(src)) {
      toast(`No notes use "${src}"`, 'err');
      return;
    }
    const affected = store.state.notes.filter((n) => n.tags.includes(src)).length;
    try {
      await store.renameTag(src, dst);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not rename tag', 'err');
      return;
    }
    from.value = '';
    to.value = '';
    // Settings is held (won't full re-render), so refresh the tag list in place
    tags = allTags(store.state.notes);
    fromList.replaceChildren(...tags.map((t) => h('option', { value: t })));
    toast(`Renamed on ${affected} notes`);
  };

  return [
    h('div', { className: 'seclabel' }, 'Tags'),
    h(
      'div',
      { className: 'btnrow', style: 'align-items:center;' },
      fromList,
      from,
      h('span', { className: 'hint' }, 'to'),
      to,
      h('button', { className: 'btn ghost', onclick: rename }, 'Rename tag'),
    ),
    h('span', { className: 'hint' }, 'Renames the tag on every note. Merges if the new name already exists. Keeps study decks from splitting over "net" vs "networking".'),
  ];
}
