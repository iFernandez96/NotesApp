import {
  COPY_ACK_MS,
  copyButton,
  copyText,
  h,
  icon,
  inField,
  isDangerCommand,
  prefersReducedMotion,
  pressEcho,
  renderCommand,
  renderInline,
  stripPlaceholders,
  toast,
  viewKeys,
} from '@/components/dom';
import type { Store } from '@/components/store';
import { allTags, findAppendTarget, noteToMarkdown, sortEntries, updateEntry } from '@/lib/notes';
import type { CardState, Entry, Note } from '@/lib/types';

// Set when a note is pinned so the pop animation replays on the rebuilt button
// after the store-driven re-render (no fragile setTimeout-before-write).
let justPinnedId: string | null = null;
// Set after adding an entry so the rebuilt quick-add input regains focus,
// keeping the "log several flags in a row" loop unbroken.
let justAppendedTo: string | null = null;

/** Card states belonging to a note and its entries, for restore-on-undo. */
function cardStatesFor(store: Store, note: Note): CardState[] {
  const ids = new Set([note.id, ...note.entries.map((e) => e.id)]);
  return store.state.cards.filter((c) => ids.has(c.refId));
}

export function renderNote(root: HTMLElement, store: Store, id: string): void {
  const note = store.note(id);
  if (!note) {
    store.go({ view: 'list' });
    return;
  }

  const view = h('div', { className: 'view manpage' });

  view.append(
    h(
      'div',
      { className: 'backrow' },
      h(
        'button',
        { className: 'btn ghost', onclick: () => store.go({ view: 'list' }) },
        icon('back', 14),
        'All notes',
      ),
      h('span', { style: 'flex:1' }),
      pinButton(store, note),
      h(
        'button',
        {
          className: 'btn ghost mdcopy',
          title: 'Copy note as markdown (y)',
          ariaLabel: 'Copy note as markdown',
          onclick: () => copyText(noteToMarkdown(note), 'Copied note as markdown'),
        },
        icon('copy', 14),
      ),
      h(
        'button',
        {
          className: 'btn ghost',
          title: 'Edit note',
          onclick: () => openEditForm(),
        },
        icon('edit', 14),
        'Edit',
      ),
      h(
        'button',
        {
          className: 'btn ghost danger',
          title: 'Delete note',
          onclick: async () => {
            const snapshot = { ...note, entries: [...note.entries] };
            const states = cardStatesFor(store, note);
            try {
              await store.deleteNote(note.id);
            } catch (err) {
              toast(err instanceof Error ? err.message : 'Could not delete note', 'err');
              return; // rollback already restored the note
            }
            store.go({ view: 'list' });
            toast(`Deleted ${note.term}`, 'ok', {
              label: 'Undo',
              run: () => {
                void store
                  .importData([{ ...snapshot, updatedAt: Date.now() }], states)
                  .then(() => toast(`Restored ${snapshot.term}`));
              },
            });
          },
        },
        icon('trash', 14),
      ),
    ),
  );

  view.append(h('div', { className: 'seclabel' }, 'Name'), h('h1', {}, note.term));
  if (note.tags.length > 0)
    view.append(
      h('div', { className: 'tags', style: 'margin-top:6px; display:flex; gap:8px;' },
        ...note.tags.map((t) => h('span', { className: 'minitag' }, t))),
    );

  view.append(
    h('div', { className: 'seclabel' }, 'Description'),
    h('p', { className: 'definition' }, ...(note.definition ? renderInline(note.definition) : ['No definition yet'])),
  );

  if (note.source) {
    view.append(sourceLine(note.source.url, note.source.title));
  }

  if (note.example) {
    view.append(h('div', { className: 'seclabel' }, 'Synopsis'), codeline(note.example));
  }

  const sortMode = note.entrySort ?? 'added';
  view.append(
    h(
      'div',
      { className: 'seclabel secrow' },
      `Options & notes (${note.entries.length})`,
      note.entries.length > 1
        ? h(
            'button',
            {
              className: 'iconbtn sorttoggle',
              title: sortMode === 'alpha' ? 'Sorted A-Z, click for capture order' : 'Capture order, click for A-Z',
              ariaLabel: 'Toggle entry sort order',
              onclick: async () => {
                try {
                  await store.patchNote(note.id, { entrySort: sortMode === 'alpha' ? 'added' : 'alpha' });
                } catch (err) {
                  toast(err instanceof Error ? err.message : 'Could not change sort', 'err');
                }
              },
            },
            icon('sort', 13),
            sortMode === 'alpha' ? 'a-z' : 'added',
          )
        : null,
    ),
  );
  for (const entry of sortEntries(note.entries, sortMode)) view.append(entryRow(store, note, entry));

  view.append(quickAdd(store, note));

  // SEE ALSO: sibling notes sharing this note's primary tag
  const related = note.tags.length
    ? store.state.notes.filter((n) => n.id !== note.id && n.tags.includes(note.tags[0]))
    : [];
  if (related.length > 0) {
    view.append(
      h('div', { className: 'seclabel' }, 'See also'),
      h(
        'div',
        { className: 'tagsuggest', style: 'margin-top:2px;' },
        ...related.slice(0, 8).map((n) =>
          h('button', { className: 'minitag related', onclick: () => store.go({ view: 'note', id: n.id }) }, n.term),
        ),
      ),
    );
  }

  const hint = h('p', { className: 'kbdhint' }, h('kbd', {}, 'Esc'), ' back · ', h('kbd', {}, 'e'), ' edit · ', h('kbd', {}, 'p'), ' pin · ', h('kbd', {}, 'y'), ' copy markdown');
  if (note.example) hint.append(' · ', h('kbd', {}, 'c'), ' copy example');
  view.append(hint);
  root.append(view);

  // Entering the note edit form replaces the whole view, discarding any dirty
  // quick-add text or open entry editor. Guard: one edit at a time.
  const openEditForm = () => {
    if (view.querySelector('[data-hold]')) {
      toast('Finish your current edit first', 'err');
      return;
    }
    view.replaceWith(editForm(store, note));
  };

  // Just added an entry: put the cursor back in the quick-add row so the next
  // flag can be typed immediately (the re-render would otherwise lose focus).
  // Always consume the flag, so navigating away mid-append can't hijack focus later.
  const wantRefocus = justAppendedTo === note.id;
  justAppendedTo = null;
  if (wantRefocus) {
    (view.querySelector('.quickadd .title-input') as HTMLInputElement | null)?.focus();
  }

  viewKeys(view, (e) => {
    if (inField(e)) {
      // First Esc while typing in quick-add blurs the field (consistent with other views)
      if (e.key === 'Escape') (e.target as HTMLElement).blur();
      return;
    }
    if (e.key === 'Escape') store.go({ view: 'list' });
    else if (e.key === 'e') {
      e.preventDefault();
      openEditForm();
    } else if (e.key === 'c' && note.example) {
      e.preventDefault();
      // Click the synopsis copy button so the icon + $ ack fire visibly
      (view.querySelector('.codeline .copybtn') as HTMLButtonElement | null)?.click();
    } else if (e.key === 'p') {
      e.preventDefault();
      (view.querySelector('.pinbtn') as HTMLButtonElement | null)?.click();
    } else if (e.key === 'y') {
      e.preventDefault();
      const btn = view.querySelector('.mdcopy') as HTMLButtonElement | null;
      pressEcho(btn);
      void copyText(noteToMarkdown(note), 'Copied note as markdown');
    }
  });
}

/**
 * Pin toggle with a tactile "tack sticks in" pop. When pinning, the pop plays
 * on the live button before the re-render lands (a beat's delay, imperceptible
 * for a local write); unpinning is calm.
 */
function pinButton(store: Store, note: Note): HTMLButtonElement {
  const btn = h('button', {
    className: `btn ghost pinbtn${note.pinned ? ' pinned' : ''}`,
    title: note.pinned ? 'Unpin (p)' : 'Pin to top (p)',
    ariaLabel: note.pinned ? 'Unpin note' : 'Pin note',
    onclick: () => {
      // Write immediately; if pinning, flag it so the pop plays on the fresh
      // button the re-render produces (see below).
      if (!note.pinned) justPinnedId = note.id;
      store.togglePin(note.id).catch((err: unknown) => {
        justPinnedId = null;
        toast(err instanceof Error ? err.message : 'Could not update pin', 'err');
      });
    },
  }, icon('pin', 14)) as HTMLButtonElement;
  // This button was just created by a re-render triggered by a pin: play the pop
  if (justPinnedId === note.id && note.pinned && !prefersReducedMotion()) {
    justPinnedId = null;
    requestAnimationFrame(() => btn.querySelector('svg')?.classList.add('pin-pop'));
  }
  return btn;
}

/** Dim provenance line: where this was captured from, opens in a new tab. */
function sourceLine(url: string, title: string): HTMLElement {
  let host = url;
  try {
    host = new URL(url).hostname.replace(/^www\./, '');
  } catch {
    // keep raw url
  }
  return h(
    'div',
    { className: 'sourceline' },
    h(
      'a',
      { href: url, target: '_blank', rel: 'noreferrer', title },
      icon('external', 12),
      host,
    ),
  );
}

export function codeline(cmd: string): HTMLElement {
  const danger = isDangerCommand(cmd);
  const multiline = cmd.includes('\n');
  const promptChar = danger ? '!' : '$';
  const dollar = h('span', { className: 'dollar' }, promptChar);

  // Copying feels like the command ran: the prompt char flips to ✓ for a beat
  let ackTimer: ReturnType<typeof setTimeout>;
  const ack = () => {
    dollar.textContent = '✓';
    dollar.classList.add('ran');
    clearTimeout(ackTimer);
    ackTimer = setTimeout(() => {
      dollar.textContent = promptChar;
      dollar.classList.remove('ran');
    }, COPY_ACK_MS);
  };

  const line = h(
    'div',
    {
      className: `codeline${danger ? ' danger' : ''}${multiline ? ' block' : ''}`,
      title: danger ? 'Careful: this command can bite' : undefined,
    },
    dollar,
    h('code', {}, ...renderCommand(cmd)),
    copyButton(stripPlaceholders(cmd)),
  );
  // The copy button (icon check-swap) bubbles a 'copied' event; sync the $ flip
  line.addEventListener('copied', ack);
  return line;
}

function entryRow(store: Store, note: Note, entry: Entry): HTMLElement {
  const row: HTMLElement = h(
    'div',
    { className: 'entry' },
    h('div', { className: 'flag' }, entry.title),
    h('div', { className: 'body' }, ...renderInline(entry.body), entry.example ? codeline(entry.example) : null),
    h(
      'div',
      { className: 'rowactions' },
      h(
        'button',
        {
          className: 'iconbtn',
          title: 'Edit entry',
          ariaLabel: `Edit entry ${entry.title}`,
          onclick: () => {
            const manpage = row.closest('.manpage');
            // One edit at a time in the note view: any other open editor OR a
            // dirty quick-add row holds a [data-hold] that would block this
            // editor's save/cancel render. Ask the user to finish rather than
            // silently discard or deadlock.
            if (manpage?.querySelector('[data-hold]')) {
              toast('Finish your current edit first', 'err');
              return;
            }
            // Disable the always-present quick-add so typing there can't add a
            // second hold and strand this editor. Re-enabled on the next full
            // render when the editor closes.
            manpage
              ?.querySelectorAll<HTMLInputElement>('.quickadd:not(.editing) input, .quickadd:not(.editing) textarea')
              .forEach((el) => {
                el.disabled = true;
              });
            row.replaceWith(entryEditRow(store, note, entry));
          },
        },
        icon('edit', 13),
      ),
      h(
        'button',
        {
          className: 'iconbtn',
          title: 'Delete entry',
          ariaLabel: `Delete entry ${entry.title}`,
          onclick: async () => {
            const index = note.entries.findIndex((e) => e.id === entry.id);
            const state = store.state.cards.find((c) => c.refId === entry.id);
            try {
              await store.deleteEntry(note.id, entry.id);
            } catch (err) {
              toast(err instanceof Error ? err.message : 'Could not delete entry', 'err');
              return;
            }
            toast(`Deleted ${entry.title}`, 'ok', {
              label: 'Undo',
              run: () => {
                const cur = store.note(note.id);
                if (!cur || cur.entries.some((e) => e.id === entry.id)) return;
                const entries = [...cur.entries];
                entries.splice(Math.min(index, entries.length), 0, entry);
                void store
                  .importData([{ ...cur, entries, updatedAt: Date.now() }], state ? [state] : [])
                  .then(() => toast(`Restored ${entry.title}`));
              },
            });
          },
        },
        icon('trash', 13),
      ),
    ),
  );
  return row;
}

/**
 * In-place entry editor. Preserves the entry id so flashcard progress
 * survives; Enter saves, Esc cancels back to the read row.
 */
function entryEditRow(store: Store, note: Note, entry: Entry): HTMLElement {
  const title = h('input', { className: 'title-input', value: entry.title, ariaLabel: 'Entry title' }) as HTMLInputElement;
  const body = h('input', { className: 'body-input', value: entry.body, ariaLabel: 'Entry description' }) as HTMLInputElement;
  const example = h('textarea', {
    className: 'example-input',
    rows: Math.max(1, (entry.example ?? '').split('\n').length),
    value: entry.example ?? '',
    placeholder: '$ example command (optional)',
    ariaLabel: 'Entry example',
  }) as HTMLTextAreaElement;

  // Cancel re-renders the whole note view (picks up any external change) rather
  // than swapping just this row, which could leave sibling entries stale.
  const cancel = () => {
    row.removeAttribute('data-hold');
    store.go({ view: 'note', id: note.id });
  };
  const save = async () => {
    const typed = title.value.trim();
    if (!typed || !body.value.trim()) {
      toast('Entry needs a title and description', 'err');
      return;
    }
    const cur = store.note(note.id) ?? note;
    if (cur.entries.some((e) => e.id !== entry.id && e.title.trim().toLowerCase() === typed.toLowerCase())) {
      toast(`"${typed}" is already on ${note.term}`, 'err');
      return;
    }
    // Keep the hold during the write so a failure leaves the editor intact
    try {
      await store.updateNote(
        updateEntry(cur, entry.id, {
          title: typed,
          body: body.value,
          example: example.value.trim().replace(/^\$\s*/, '') || undefined,
        }, Date.now()),
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update entry', 'err');
      return; // hold still present, editor stays
    }
    row.removeAttribute('data-hold'); // success: let the note view repaint
    store.go({ view: 'note', id: note.id });
    toast('Entry updated');
  };

  const row = h(
    'div',
    // data-hold: a background note write must not tear down this dirty edit row
    { className: 'quickadd editing', 'data-hold': '' },
    h('div', { className: 'row' }, title, body),
    example,
    h(
      'div',
      { className: 'btnrow', style: 'margin-top:8px;' },
      h('button', { className: 'btn primary', onclick: save }, 'Save'),
      h('button', { className: 'btn ghost', onclick: cancel }, 'Cancel'),
    ),
  );

  row.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      cancel();
    } else if (e.key === 'Enter' && (e.target !== example || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void save();
    }
  });
  requestAnimationFrame(() => body.focus());
  return row;
}

/** Always-visible add-entry row: title + body inline, optional example below. */
function quickAdd(store: Store, note: Note): HTMLElement {
  const title = h('input', {
    className: 'title-input',
    placeholder: '-flag',
    ariaLabel: 'Entry title',
  }) as HTMLInputElement;
  const body = h('input', {
    className: 'body-input',
    placeholder: 'What it does · Enter to add',
    ariaLabel: 'Entry description',
  }) as HTMLInputElement;
  const example = h('textarea', {
    className: 'example-input',
    rows: 1,
    placeholder: '$ example command (optional, multi-line ok, Ctrl+Enter to add)',
    ariaLabel: 'Entry example',
  }) as HTMLTextAreaElement;
  // Grow with content so pasted multi-line commands stay visible
  example.addEventListener('input', () => {
    example.rows = Math.min(8, Math.max(1, example.value.split('\n').length));
  });

  let saving = false;
  const save = async () => {
    if (saving) return; // no duplicate entry from a fast second Enter
    // If an entry editor is open its [data-hold] would block this append's
    // render, leaving a zombie row. Finish that edit first.
    if (row.closest('.manpage')?.querySelector('.quickadd.editing')) {
      toast('Finish your entry edit first', 'err');
      return;
    }
    if (!title.value.trim() || !body.value.trim()) {
      toast('Entry needs a title and description', 'err');
      return;
    }
    const typed = title.value.trim().toLowerCase();
    const current = store.note(note.id) ?? note;
    if (current.entries.some((e) => e.title.trim().toLowerCase() === typed)) {
      toast(`"${title.value.trim()}" is already on ${note.term}`, 'err');
      return;
    }
    saving = true;
    justAppendedTo = note.id; // refocus the rebuilt quick-add row after the re-render
    try {
      // Keep the dirty-hold DURING the write (so a mid-flight deferred render
      // can't wipe the draft); the append's own emit is held, then released on
      // success below, letting the deferred render rebuild the row fresh.
      await store.appendEntry(note.id, {
        title: title.value,
        body: body.value,
        example: example.value
          .split('\n')
          .map((l) => l.replace(/^[$#]\s*/, ''))
          .join('\n')
          .trim() || undefined,
      });
      row.removeAttribute('data-hold'); // success: replay the held append render
      toast(`Added to ${note.term}`);
    } catch (err) {
      // e.g. the note was deleted on another surface: keep the typed entry (hold intact)
      justAppendedTo = null;
      saving = false;
      toast(err instanceof Error ? err.message : 'Could not add entry', 'err');
    }
  };

  const onEnter = (e: KeyboardEvent) => {
    // In the example textarea plain Enter inserts a newline; Ctrl+Enter saves
    if (e.key === 'Enter' && (e.target !== example || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void save();
    }
  };
  title.addEventListener('keydown', onEnter);
  body.addEventListener('keydown', onEnter);
  example.addEventListener('keydown', onEnter);

  const row = h(
    'div',
    { className: 'quickadd' },
    h('div', { className: 'row' }, title, body),
    example,
  );
  // Protect a half-typed entry from a background note write: hold while dirty
  const syncHold = () => {
    const dirty = !!(title.value || body.value || example.value);
    if (dirty) row.setAttribute('data-hold', '');
    else row.removeAttribute('data-hold');
  };
  for (const f of [title, body, example]) f.addEventListener('input', syncHold);
  return row;
}

function editForm(store: Store, note: Note): HTMLElement {
  const term = field('Term', note.term, true);
  const definition = area('Definition', note.definition);
  const example = area('Example (optional)', note.example ?? '', true, Math.max(1, (note.example ?? '').split('\n').length));
  const tags = field('Tags (comma separated)', note.tags.join(', '), false);

  const save = async () => {
    const typed = term.input.value.trim() || note.term;
    // Renaming onto another note's term creates a confusing near-duplicate
    const clash = findAppendTarget(
      store.state.notes.filter((n) => n.id !== note.id),
      typed,
    );
    if (clash && clash.term.toLowerCase() === typed.toLowerCase()) {
      toast(`A "${clash.term}" note already exists`, 'err');
      return;
    }
    // Keep the hold DURING the write so a failure leaves the form intact to retry
    try {
      // Re-read the note so a concurrent append/pin isn't overwritten by a stale snapshot
      await store.updateNote({
        ...(store.note(note.id) ?? note),
        term: typed,
        definition: definition.input.value.trim(),
        example: example.input.value
          .split('\n')
          .map((l) => l.replace(/^[$#]\s*/, ''))
          .join('\n')
          .trim() || undefined,
        tags: tags.input.value.split(',').map((t) => t.trim()).filter(Boolean),
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save changes', 'err');
      return; // hold still present, form stays mounted
    }
    leaving(); // success: release the hold, then show the updated note
    store.go({ view: 'note', id: note.id });
  };

  const view = h(
    'div',
    // data-hold: a background note write must not tear down this dirty form
    { className: 'view manpage', 'data-hold': '' },
    h('div', { className: 'seclabel' }, `Edit ${note.term}`),
    term.el,
    definition.el,
    example.el,
    tags.el,
    tagSuggestRow(allTags(store.state.notes), tags.input),
    h(
      'div',
      { className: 'btnrow' },
      h('button', { className: 'btn primary', onclick: save }, 'Save changes'),
      h(
        'button',
        { className: 'btn ghost', onclick: () => { leaving(); store.go({ view: 'note', id: note.id }); } },
        'Cancel',
      ),
    ),
  );

  // Release the render lock so save/cancel can repaint the note view
  const leaving = () => view.removeAttribute('data-hold');

  viewKeys(view, (e) => {
    if (e.key === 'Escape') {
      // First Esc blurs the field (protecting the edit); second cancels
      if (inField(e)) (e.target as HTMLElement).blur();
      else { leaving(); store.go({ view: 'note', id: note.id }); }
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
  });
  return view;
}

/**
 * Existing tags as toggle chips under a comma-separated tags input.
 * Keeps tag names consistent so study-by-tag decks do not fragment.
 */
export function tagSuggestRow(all: string[], input: HTMLInputElement): HTMLElement | null {
  if (all.length === 0) return null;
  const current = () => input.value.split(',').map((t) => t.trim()).filter(Boolean);
  const row = h('div', { className: 'tagsuggest' });
  const sync = () => {
    const cur = current();
    for (const b of row.children) b.setAttribute('aria-pressed', String(cur.includes(b.textContent ?? '')));
  };
  for (const t of all) {
    row.append(
      h(
        'button',
        {
          className: 'minitag',
          type: 'button',
          onclick: () => {
            const cur = current();
            input.value = (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]).join(', ');
            sync();
          },
        },
        t,
      ),
    );
  }
  input.addEventListener('input', sync);
  sync();
  return row;
}

export function field(label: string, value: string, mono: boolean) {
  const input = h('input', { className: mono ? 'mono' : '', value }) as HTMLInputElement;
  return { el: h('div', { className: 'field' }, h('label', {}, label), input), input };
}

export function area(label: string, value: string, mono = false, rows = 3) {
  const input = h('textarea', { rows, value, className: mono ? 'mono' : '' }) as HTMLTextAreaElement;
  return { el: h('div', { className: 'field' }, h('label', {}, label), input), input };
}
