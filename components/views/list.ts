import { clear, h, icon, timeAgo } from '@/components/dom';
import type { Store } from '@/components/store';
import { allTags, filterByTag, searchNotes } from '@/lib/notes';
import type { Note } from '@/lib/types';

// The entrance stagger is a first-impression flourish: play it once per app
// session, never again on back-navigation.
let staggeredOnce = false;

export function renderList(root: HTMLElement, store: Store): void {
  const { notes, query, tag } = store.state;

  const results = h('div', { className: 'notelist', role: 'list' });
  let localFirstPaint = true;
  const paint = () => {
    clear(results);
    // Stagger only on the very first list mount of the session; re-filtering and
    // back-navigation must feel instant, not re-cascade.
    const stagger = !staggeredOnce && localFirstPaint;
    results.classList.toggle('no-stagger', !stagger);
    if (stagger) staggeredOnce = true;
    localFirstPaint = false;
    const shown = filterByTag(searchNotes(store.state.notes, store.state.query), store.state.tag);
    if (shown.length === 0) {
      results.append(emptyState(store));
      return;
    }
    shown.forEach((note, i) => results.append(noteRow(note, store, i)));
  };

  const search = h('input', {
    className: 'search',
    type: 'search',
    placeholder: 'Search notes…  ( / )',
    value: query,
    ariaLabel: 'Search notes',
    oninput: (e: Event) => {
      store.state.query = (e.target as HTMLInputElement).value;
      paint();
    },
    onkeydown: (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        (results.querySelector('.noterow') as HTMLElement | null)?.focus();
      } else if (e.key === 'Enter') {
        // fzf reflex: Enter from the search box opens the top hit
        e.preventDefault();
        (results.querySelector('.noterow') as HTMLElement | null)?.click();
      }
    },
  }) as HTMLInputElement;

  const newBtn = h(
    'button',
    {
      className: 'btn primary',
      onclick: () => store.go({ view: 'new' }),
      title: 'New note (n)',
    },
    icon('plus', 14),
    'New',
  );

  const tagrow = h('div', { className: 'tagrow' });
  const tags = allTags(notes);
  if (tags.length > 0) {
    for (const t of tags) {
      tagrow.append(
        h(
          'button',
          {
            className: 'chip',
            'aria-pressed': String(t === tag),
            onclick: () => {
              store.state.tag = store.state.tag === t ? null : t;
              // repaint chips + list without a full view re-render
              for (const chip of tagrow.children)
                chip.setAttribute(
                  'aria-pressed',
                  String(chip.textContent === store.state.tag),
                );
              paint();
            },
          },
          t,
        ),
      );
    }
  }

  const view = h('div', { className: 'view' }, h('div', { className: 'searchrow' }, search, newBtn), tagrow, results);
  paint();
  root.append(view);

  // Keyboard: / focuses search, n new note, arrows or j/k navigate rows (fzf/vim)
  view.addEventListener('keydown', (e) => {
    const inField = /^(INPUT|TEXTAREA)$/.test((e.target as HTMLElement).tagName);
    const down = e.key === 'ArrowDown' || e.key === 'j';
    const up = e.key === 'ArrowUp' || e.key === 'k';
    if (e.key === '/' && !inField) {
      e.preventDefault();
      search.focus();
      search.select();
    } else if (e.key === 'n' && !inField) {
      e.preventDefault();
      store.go({ view: 'new' });
    } else if ((down || up) && !inField) {
      const rows = [...results.querySelectorAll<HTMLElement>('.noterow')];
      const idx = rows.indexOf(document.activeElement as HTMLElement);
      const next = down ? rows[idx + 1] : (rows[idx - 1] ?? search);
      if (next) {
        e.preventDefault();
        next.focus();
      }
    }
  });

  if (store.surface !== 'popup') search.focus();
}

function noteRow(note: Note, store: Store, i = 0): HTMLElement {
  const query = store.state.query;
  return h(
    'button',
    {
      className: 'noterow',
      role: 'listitem',
      // Cap the cascade: nothing past the 8th row waits
      style: `--row-i:${Math.min(i, 8)}`,
      onclick: () => store.go({ view: 'note', id: note.id }),
    },
    h(
      'div',
      { className: 'term' },
      note.pinned ? h('span', { className: 'pinmark', title: 'Pinned' }, icon('pin', 11)) : null,
      ...highlight(note.term, query),
      h('span', { className: 'meta' }, entryMeta(note), ' · ', timeAgo(note.updatedAt)),
    ),
    // Backticks are code fences in the note view; in the compact row just show the text
    h('div', { className: 'snippet' }, ...highlight(note.definition.replace(/`/g, ''), query)),
    note.tags.length > 0 &&
      h('div', { className: 'tags' }, ...note.tags.map((t) => h('span', { className: 'minitag' }, t))),
  );
}

/** Wrap query-word matches in <mark> so results show WHERE they hit. */
function highlight(text: string, query: string): (Node | string)[] {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [text];
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = text.split(new RegExp(`(${escaped.join('|')})`, 'gi'));
  return parts.map((p, i) => (i % 2 === 1 ? h('mark', { className: 'hl' }, p) : p));
}

function entryMeta(note: Note): string {
  const n = note.entries.length;
  return n === 0 ? 'no entries' : n === 1 ? '1 entry' : `${n} entries`;
}

function emptyState(store: Store): HTMLElement {
  const query = store.state.query.trim();
  if (query) {
    // Failed lookup = capture opportunity: offer to create the note right here
    return h(
      'div',
      { className: 'empty' },
      h('p', {}, 'No notes for ', h('span', { className: 'mono' }, query), '.'),
      h(
        'button',
        {
          className: 'btn primary',
          style: 'margin-top:10px;',
          onclick: () => store.go({ view: 'new', term: query }),
        },
        icon('plus', 14),
        `Create "${query.length > 32 ? `${query.slice(0, 29)}…` : query}"`,
      ),
    );
  }
  if (store.state.tag) {
    return h(
      'div',
      { className: 'empty' },
      h('p', {}, 'Nothing matches.'),
      h('p', {}, 'Try fewer words, or clear the tag filter.'),
    );
  }
  // First-run screen: the prompt types itself once, then the cursor idles
  return h(
    'div',
    { className: 'empty' },
    h(
      'div',
      { className: 'art' },
      h('span', { className: 'typeon' }, '$ man everything'),
      '\nNo manual entry yet ',
      h('span', { className: 'cursor' }, '▌'),
    ),
    h('p', {}, 'No notes yet.'),
    h('p', {}, 'Press Alt+N on any page to capture, or hit New here.'),
  );
}
