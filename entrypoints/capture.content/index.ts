/**
 * Quick-capture overlay. Opens over any page via Alt+N or the context menu.
 * Renders in a Shadow DOM so page CSS can't touch it.
 */
import './style.css';
import { createLogger } from '@/lib/log';
import type { AiDraft, AllData, AppMessage, OverlayMessage } from '@/lib/messages';
import { sendMessage } from '@/lib/messages';
import { allTags, findAppendTarget } from '@/lib/notes';
import type { Note } from '@/lib/types';

const log = createLogger('capture-widget');

export default defineContentScript({
  matches: ['<all_urls>'],
  cssInjectionMode: 'ui',

  async main(ctx) {
    window.addEventListener('error', (e) => {
      void log.error('uncaught error', e.message, `${e.filename}:${e.lineno}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
      void log.error('unhandled rejection', e.reason);
    });

    let ui: Awaited<ReturnType<typeof createShadowRootUi<void>>> | null = null;
    let opening = false;

    browser.runtime.onMessage.addListener((message: OverlayMessage | AppMessage) => {
      if (message.type !== 'toggleOverlay') return;
      if (opening) return; // a mount is already in flight
      if (ui) {
        ui.remove();
        ui = null;
        return;
      }
      opening = true;
      void (async () => {
        const selection = message.selection || window.getSelection()?.toString() || '';
        ui = await createShadowRootUi(ctx, {
          name: 'linux-notes-capture',
          position: 'overlay',
          anchor: 'body',
          onMount(container) {
            buildForm(container, selection, () => {
              ui?.remove();
              ui = null;
            });
          },
        });
        ui.mount();
      })().finally(() => {
        opening = false;
      });
    });
  },
});

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function')
      node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k in node) (node as any)[k] = v;
    else node.setAttribute(k, String(v));
  }
  node.append(...children.filter((c): c is Node | string => !!c));
  return node;
}

/** Unsaved form state, kept per page load so a stray Esc costs nothing. */
let draft: { term: string; definition: string; example: string; tags: string; entryTitle: string } | null = null;

function buildForm(container: HTMLElement, selection: string, removeUi: () => void): void {
  let notes: Note[] = [];
  let appendTarget: Note | null = null;
  let closing = false;

  const shortSelection = selection.trim().length > 0 && selection.trim().length <= 48;
  const pageSource = { url: location.href.split('#')[0], title: document.title };

  // Dismiss with an accelerate-out beat, then remove the shadow root. Reduced
  // motion (and a missed transitionend) fall back to an immediate removal.
  const close = () => {
    if (closing) return;
    closing = true;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      removeUi();
      return;
    }
    panel.classList.add('out');
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      removeUi();
    };
    panel.addEventListener('transitionend', finish, { once: true });
    setTimeout(finish, 200);
  };

  // --- fields (selection wins its slot, a restored draft fills the rest) ---
  const term = el('input', {
    className: 'mono',
    placeholder: 'nmap, ssh -L, inode…',
    value: shortSelection ? selection.trim() : draft?.term ?? '',
  }) as HTMLInputElement;
  const definition = el('textarea', {
    placeholder: 'What it means',
    value: (!shortSelection && selection.trim()) || draft?.definition || '',
  }) as HTMLTextAreaElement;
  const example = el('textarea', {
    className: 'mono',
    rows: 1,
    placeholder: 'example command (optional)',
    value: draft?.example ?? '',
  }) as HTMLTextAreaElement;
  example.addEventListener('input', () => {
    example.rows = Math.min(6, Math.max(1, example.value.split('\n').length));
  });
  const tags = el('input', { placeholder: 'tags, comma separated', value: draft?.tags ?? '' }) as HTMLInputElement;
  const tagSuggest = el('div', { className: 'tagsuggest', hidden: true }) as HTMLDivElement;

  // Existing tags as toggle chips, filled once notes arrive
  const buildTagChips = () => {
    const current = () => tags.value.split(',').map((t) => t.trim()).filter(Boolean);
    const sync = () => {
      const cur = current();
      for (const b of tagSuggest.children) b.setAttribute('aria-pressed', String(cur.includes(b.textContent ?? '')));
    };
    tagSuggest.replaceChildren(
      ...allTags(notes).map((t) =>
        el(
          'button',
          {
            className: 'minitag',
            type: 'button',
            onclick: () => {
              const cur = current();
              tags.value = (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]).join(', ');
              sync();
            },
          },
          t,
        ),
      ),
    );
    tags.addEventListener('input', sync);
    sync();
  };

  const entryTitle = el('input', {
    className: 'mono',
    placeholder: '-flag or subtopic',
    value: draft?.entryTitle ?? '',
  }) as HTMLInputElement;

  // Keep the draft current on every keystroke; cleared on successful save
  const saveDraft = () => {
    draft = {
      term: term.value,
      definition: definition.value,
      example: example.value,
      tags: tags.value,
      entryTitle: entryTitle.value,
    };
  };
  for (const f of [term, definition, example, tags, entryTitle]) f.addEventListener('input', saveDraft);

  const modeBadge = el('span', { className: 'mode', hidden: true }) as HTMLSpanElement;
  const appendNote = el('div', { className: 'appendnote', hidden: true }) as HTMLDivElement;
  const status = el('div', { className: 'status', role: 'status' }) as HTMLDivElement;
  const pageChips = el('div', { className: 'pagechips', hidden: true }) as HTMLDivElement;

  // Notes previously captured from this exact page: one click into append mode
  const buildPageChips = () => {
    const here = notes.filter(
      (n) => n.source?.url === pageSource.url || n.entries.some((e) => e.source?.url === pageSource.url),
    );
    pageChips.hidden = here.length === 0;
    if (here.length === 0) return;
    pageChips.replaceChildren(
      el('span', { className: 'pagechips-label' }, 'from this page:'),
      ...here.slice(0, 5).map((n) =>
        el(
          'button',
          {
            className: 'minitag',
            type: 'button',
            onclick: () => {
              term.value = n.term;
              updateMode();
              entryTitle.focus();
            },
          },
          n.term,
        ),
      ),
    );
  };

  // Entry mode reuses definition/example and adds its own title field
  const entryFields = el('div', { hidden: true }, fieldWrap('Entry title', entryTitle));

  const setStatus = (msg: string, kind: '' | 'err' | 'ok' = '') => {
    status.textContent = msg;
    status.className = `status ${kind}`.trim();
  };

  const updateMode = () => {
    appendTarget = findAppendTarget(notes, term.value) ?? null;
    const appendMode = appendTarget !== null;
    modeBadge.hidden = !appendMode;
    appendNote.hidden = !appendMode;
    entryFields.hidden = !appendMode;
    tags.parentElement!.hidden = appendMode;
    tagSuggest.hidden = appendMode || tagSuggest.children.length === 0;
    if (appendMode) {
      modeBadge.textContent = 'append';
      appendNote.replaceChildren(
        'Adding an entry to your ',
        el('span', { className: 'mono' }, appendTarget!.term),
        ' note',
      );
      if (!entryTitle.value && term.value.trim() !== appendTarget!.term) {
        entryTitle.value = term.value.trim().replace(appendTarget!.term, '').trim();
      }
    }
  };
  term.addEventListener('input', updateMode);

  // --- AI ---
  const aiBtn = el('button', {
    className: 'btn',
    type: 'button',
    onclick: async () => {
      const hasSelection = selection.trim().length > 0;
      const t = term.value.trim();
      if (!hasSelection && !t) {
        setStatus('Select text on the page or type a term first', 'err');
        return;
      }
      aiBtn.classList.add('busy');
      setStatus('');
      try {
        const draft = hasSelection && !t
          ? await sendMessage<AiDraft>({ type: 'aiExplain', text: selection, pageTitle: document.title })
          : await sendMessage<AiDraft>({ type: 'aiAutofill', term: t || selection.trim() });
        if (!term.value) term.value = draft.term;
        definition.value = draft.definition;
        if (draft.example) example.value = draft.example;
        if (draft.tags.length && !tags.value) tags.value = draft.tags.join(', ');
        updateMode();
        saveDraft(); // programmatic fills fire no input events
      } catch (err) {
        void log.error('AI fill failed', err);
        setStatus(err instanceof Error ? err.message : 'AI request failed', 'err');
      } finally {
        aiBtn.classList.remove('busy');
      }
    },
  }, 'AI fill') as HTMLButtonElement;

  // --- save ---
  let saving = false;
  const cleanExample = () =>
    example.value
      .split('\n')
      .map((l) => l.replace(/^[$#]\s*/, ''))
      .join('\n')
      .trim() || undefined;

  /** stay=true (Shift+Enter): save, then reset for the next capture from this page. */
  const save = async (stay = false) => {
    if (saving) return;
    saving = true;
    try {
      let savedLabel: string;
      if (appendTarget) {
        if (!entryTitle.value.trim() || !definition.value.trim()) {
          setStatus('Entry needs a title and a description', 'err');
          saving = false;
          return;
        }
        savedLabel = `${appendTarget.term} ${entryTitle.value.trim()}`;
        notes = await sendMessage<Note[]>({
          type: 'appendEntry',
          noteId: appendTarget.id,
          input: {
            title: entryTitle.value,
            body: definition.value,
            example: cleanExample(),
            source: pageSource,
          },
        });
      } else {
        if (!term.value.trim()) {
          setStatus('Term is required', 'err');
          saving = false;
          return;
        }
        savedLabel = term.value.trim();
        notes = await sendMessage<Note[]>({
          type: 'createNote',
          input: {
            term: term.value,
            definition: definition.value,
            example: cleanExample(),
            tags: tags.value.split(',').map((t) => t.trim()).filter(Boolean),
            source: pageSource,
          },
        });
      }
      draft = null;
      setStatus(`saved ${savedLabel} ✓`, 'ok');
      if (stay) {
        // Keep tags: successive captures from one article usually share them
        term.value = '';
        definition.value = '';
        example.value = '';
        example.rows = 1;
        entryTitle.value = '';
        saving = false;
        buildPageChips(); // the note just saved from this page joins the chips
        updateMode();
        term.focus();
        // Green edge-sweep acknowledges each rapid capture
        panel.classList.remove('savedflash');
        void panel.offsetWidth;
        panel.classList.add('savedflash');
        return;
      }
      // The button itself confirms the commit before the panel closes
      saveBtn.classList.add('saved');
      saveBtn.textContent = 'Saved ✓';
      setTimeout(close, 450);
      // Stay locked on success; the overlay is about to close
    } catch (err) {
      void log.error('save failed', err);
      setStatus(err instanceof Error ? err.message : 'Save failed', 'err');
      saving = false;
    }
  };

  const saveBtn = el('button', { className: 'btn primary', type: 'button', onclick: () => void save() }, 'Save');

  const panel = el('div', { className: 'panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Capture note' },
    el('div', { className: 'head' },
      el('span', { className: 'title' }, el('span', { className: 'prompt' }, '❯'), 'linux-notes'),
      modeBadge,
      el('span', { className: 'spacer' }),
      el('button', { className: 'x', type: 'button', title: 'Close (Esc)', onclick: close }, '✕'),
    ),
    pageChips,
    fieldWrap('Term', term),
    appendNote,
    entryFields,
    fieldWrap('Definition', definition),
    fieldWrap('Example', example),
    fieldWrap('Tags', tags),
    tagSuggest,
    el('div', { className: 'row' },
      saveBtn,
      aiBtn,
      el('span', { className: 'spacer' }),
      status,
    ),
    el('div', { className: 'hint' }, 'Enter save · Shift+Enter save + next · Esc close'),
  );

  const wrap = el('div', { className: 'wrap' }, panel);
  container.append(wrap);

  wrap.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      close();
    } else if (e.key === 'Tab') {
      // Trap focus inside the panel; without this Tab escapes into the hidden page
      const focusables = [...panel.querySelectorAll<HTMLElement>('button,input,textarea')].filter(
        (f) => !f.hidden && f.offsetParent !== null,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    } else if (
      e.key === 'Enter' &&
      ((e.target as HTMLElement).tagName !== 'TEXTAREA' || e.ctrlKey || e.metaKey)
    ) {
      // Shift means save and keep capturing from this page
      e.preventDefault();
      void save(e.shiftKey);
    }
  });
  wrap.addEventListener('keyup', (e) => e.stopPropagation());
  wrap.addEventListener('keypress', (e) => e.stopPropagation());

  requestAnimationFrame(() => {
    panel.classList.add('in');
    (shortSelection || !selection ? term : entryTitle).focus();
    term.select();
  });

  // Load notes for append detection (async, non-blocking)
  void sendMessage<AllData>({ type: 'getAll' }).then((data) => {
    notes = data.notes;
    buildTagChips();
    buildPageChips();
    updateMode();
  });
}

function fieldWrap(label: string, input: HTMLElement): HTMLElement {
  return el('div', { className: 'field' }, el('label', {}, label), input);
}
