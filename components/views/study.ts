import { clear, h, icon, inField, prefersReducedMotion, pressEcho, renderInline, toast, viewKeys } from '@/components/dom';
import type { Store } from '@/components/store';
import { allTags, sortByUpdated } from '@/lib/notes';
import {
  bestDay,
  boxCounts,
  buildDeck,
  captureUndo,
  dayKey,
  streak,
  diffAnswer,
  dueCount,
  dueForecast,
  heatCells,
  nextIntervalLabel,
  sessionOrder,
  suspendedCount,
  troubleCards,
} from '@/lib/study';
import type { Card, ReviewUndo } from '@/lib/study';
import { codeline } from './note';

/** Study hub: cheatsheet (reading) + flashcards. */
export function renderStudy(root: HTMLElement, store: Store): void {
  const notes = store.state.notes;
  const deck = buildDeck(notes);
  const now = Date.now();
  const due = dueCount(deck, store.state.cards, now);

  if (notes.length === 0) {
    root.append(
      h(
        'div',
        { className: 'view' },
        h(
          'div',
          { className: 'empty' },
          h(
            'div',
            { className: 'art' },
            '$ study\n',
            h('span', { className: 'mono' }, 'no cards found '),
            h('span', { className: 'cursor' }, '▌'),
          ),
          h('p', {}, 'Nothing to study yet.'),
          h('p', {}, 'Capture a few notes first. Each note and entry becomes a card.'),
        ),
      ),
    );
    return;
  }

  const view = h(
    'div',
    { className: 'view' },
    h('div', { className: 'seclabel' }, 'Study'),
    h(
      'div',
      { className: 'studygrid' },
      h(
        'button',
        { className: 'studycard', onclick: () => startFlashcards(root, store, null) },
        h('div', { className: 'title' }, 'Flashcards'),
        h('div', { className: 'sub' }, `${deck.length} cards from your notes. Missed cards come back sooner.`),
        h('div', { className: 'due' }, due > 0 ? `${due} due now` : 'All caught up, free practice'),
      ),
      h(
        'button',
        { className: 'studycard', onclick: () => startFlashcards(root, store, null, true, true) },
        h('div', { className: 'title' }, 'Type it'),
        h('div', { className: 'sub' }, 'See the description, type the command. The closest thing to the real prompt.'),
      ),
      h(
        'button',
        { className: 'studycard', onclick: () => startFlashcards(root, store, null, true) },
        h('div', { className: 'title' }, 'Flashcards reversed'),
        h('div', { className: 'sub' }, 'See the definition, recall the command. Harder, sticks better.'),
      ),
      h(
        'button',
        { className: 'studycard', onclick: () => renderCheatsheet(root, store) },
        h('div', { className: 'title' }, 'Cheatsheet'),
        h('div', { className: 'sub' }, 'Everything on one page, grouped by tag. Read it like a man page, or Ctrl+P for a clean printout.'),
      ),
    ),
    progressBar(deck.length, store),
    heatmapSection(store),
    troubleSection(store, deck),
    tagMastery(store, deck, (tag) => startFlashcards(root, store, tag)),
  );
  root.append(view);
  viewKeys(view, (e) => {
    if (e.key === 'Escape' && !inField(e)) store.go({ view: 'list' });
  });
}

/** Leitner box distribution plus the due-load forecast. */
function progressBar(deckSize: number, store: Store): HTMLElement | null {
  if (deckSize === 0) return null;
  const deck = buildDeck(store.state.notes);
  const counts = boxCounts(deck, store.state.cards);
  const f = dueForecast(deck, store.state.cards, Date.now());
  const suspended = suspendedCount(deck, store.state.cards);
  const seg = (n: number, cls: string) =>
    n > 0 ? h('span', { className: `seg ${cls}`, style: `flex:${n}` }) : null;
  return h(
    'div',
    { className: 'boxprogress' },
    h('div', { className: 'boxbar' }, seg(counts.unseen, 'new'), seg(counts.learning, 'learning'), seg(counts.known, 'known')),
    h(
      'div',
      { className: 'boxlegend' },
      `${counts.unseen} new · ${counts.learning} learning · ${counts.known} known${suspended > 0 ? ` · ${suspended} suspended` : ''}`,
      suspended > 0
        ? h(
            'button',
            {
              className: 'btn ghost',
              style: 'margin-left:10px; padding:1px 8px; font-size:11px;',
              onclick: async () => {
                await store.unsuspendAll();
                toast(`${suspended} cards back in rotation`);
              },
            },
            'Unsuspend all',
          )
        : null,
    ),
    h(
      'div',
      { className: 'boxlegend' },
      `${f.now} due now · ${f.tomorrow} by tomorrow · ${f.week} this week`,
    ),
  );
}

/** Cards missed 4+ times: the card (or the note behind it) needs a rewrite. */
function troubleSection(store: Store, deck: Card[]): HTMLElement | null {
  const trouble = troubleCards(deck, store.state.cards, 4).slice(0, 6);
  if (trouble.length === 0) return null;
  return h(
    'div',
    {},
    h('div', { className: 'seclabel' }, `Trouble cards (${trouble.length})`),
    h(
      'div',
      { className: 'troublelist' },
      ...trouble.map((c) => {
        const lapses = store.state.cards.find((s) => s.refId === c.refId)?.lapses ?? 0;
        return h(
          'button',
          {
            className: 'troublerow',
            title: 'Open the note to rewrite or trim this card',
            onclick: () => store.go({ view: 'note', id: c.noteId }),
          },
          h('span', { className: 'mono' }, c.front),
          h('span', { className: 'lapses' }, `missed x${lapses}`),
        );
      }),
    ),
    h('div', { className: 'hint' }, 'Repeatedly missed cards usually mean the note needs a rewrite, or the card deserves suspending (s during a session).'),
  );
}

/** 12 weeks of study days, GitHub-contribution style. Shown once it has data. */
function heatmapSection(store: Store): HTMLElement | null {
  const log = store.state.studyLog;
  if (Object.keys(log).length === 0) return null;
  const now = Date.now();
  const cols = heatCells(log, now, 12);
  const today = dayKey(now);
  const level = (n: number) => (n === 0 ? 0 : n < 3 ? 1 : n < 10 ? 2 : 3);
  const grid = h(
    'div',
    { className: 'heatmap', role: 'img', ariaLabel: 'Reviews per day, last 12 weeks' },
    ...cols.map((col) =>
      h(
        'div',
        { className: 'heatcol' },
        ...col.map((c) =>
          h('span', {
            className: `heatcell l${level(c.count)}${c.key === today ? ' today' : ''}`,
            title:
              c.key === today && c.count === 0
                ? `${c.key}: nothing yet today`
                : `${c.key}: ${c.count} ${c.count === 1 ? 'review' : 'reviews'}`,
          }),
        ),
      ),
    ),
  );
  const best = bestDay(log);
  const run = streak(log, now);
  return h(
    'div',
    { className: 'heatwrap' },
    h('div', { className: 'seclabel' }, 'Last 12 weeks'),
    grid,
    h(
      'div',
      { className: 'boxlegend' },
      run > 0 ? h('span', { className: 'streak' }, `${run}-day streak`) : null,
      run > 0 ? '  ·  ' : null,
      `best day: ${best} ${best === 1 ? 'review' : 'reviews'}`,
    ),
  );
}

/** Per-tag decks with real mastery bars: the honest room-completion pattern. */
function tagMastery(store: Store, deck: Card[], onPick: (tag: string) => void): HTMLElement | null {
  const tags = allTags(store.state.notes);
  if (tags.length === 0) return null;
  const now = Date.now();
  return h(
    'div',
    {},
    h('div', { className: 'seclabel' }, 'Focus a tag'),
    h(
      'div',
      { className: 'taglist' },
      ...tags.map((t) => {
        const sub = deck.filter((c) => c.tags.includes(t));
        const counts = boxCounts(sub, store.state.cards);
        const due = dueCount(deck, store.state.cards, now, t);
        const seg = (n: number, cls: string) =>
          n > 0 ? h('span', { className: `seg ${cls}`, style: `flex:${n}` }) : null;
        return h(
          'button',
          {
            className: 'tagmastery',
            onclick: () => onPick(t),
            title: `${counts.known} known · ${counts.learning} learning · ${counts.unseen} new`,
          },
          h('span', { className: 'tname' }, t),
          h('span', { className: 'boxbar mini' }, seg(counts.unseen, 'new'), seg(counts.learning, 'learning'), seg(counts.known, 'known')),
          h('span', { className: 'tdue' }, due > 0 ? `${due} due` : `${sub.length} cards`),
        );
      }),
    ),
  );
}

/* ---------- cheatsheet ---------- */

function renderCheatsheet(root: HTMLElement, store: Store): void {
  clear(root);
  const notes = store.state.notes;
  const groups = new Map<string, typeof notes>();
  for (const note of sortByUpdated(notes)) {
    const key = note.tags[0] ?? 'untagged';
    groups.set(key, [...(groups.get(key) ?? []), note]);
  }

  const commandCount = notes.reduce((n, note) => n + 1 + note.entries.length, 0);
  const view = h(
    'div',
    // data-hold: the cheatsheet isn't a route, so a background note write would
    // otherwise re-render the study hub and yank the reader out mid-page
    { className: 'view cheatsheet', 'data-hold': '' },
    h(
      'div',
      { className: 'backrow', style: 'display:flex; align-items:center; gap:10px; margin-bottom:10px;' },
      h('button', { className: 'btn ghost', onclick: () => leave(() => store.go({ view: 'study' })) }, icon('back', 14), 'Study'),
      h('span', { style: 'flex:1' }),
      h('button', { className: 'btn ghost', title: 'Print or save as PDF', onclick: () => window.print() }, 'Print'),
    ),
    h('div', { className: 'seclabel' }, `Cheatsheet · ${commandCount} commands`),
  );
  const leave = (go: () => void) => {
    view.removeAttribute('data-hold');
    go();
  };

  viewKeys(view, (e) => {
    if (e.key === 'Escape') leave(() => store.go({ view: 'study' }));
  });

  for (const [tag, group] of groups) {
    const section = h('div', { className: 'group' }, h('div', { className: 'seclabel' }, tag));
    for (const note of group) {
      const open = () => store.go({ view: 'note', id: note.id });
      section.append(
        h(
          'button',
          { className: 'cheatline', onclick: open, title: `Open ${note.term}` },
          h('span', { className: 'cmd' }, note.term),
          h('span', { className: 'desc' }, ...renderInline(note.definition)),
        ),
      );
      for (const entry of note.entries) {
        section.append(
          h(
            'button',
            { className: 'cheatline sub', onclick: open, title: `Open ${note.term}` },
            h('span', { className: 'cmd' }, entry.title),
            h('span', { className: 'desc' }, ...renderInline(entry.body || entry.example || '')),
          ),
        );
      }
    }
    view.append(section);
  }
  view.append(h('p', { className: 'kbdhint' }, h('kbd', {}, 'Esc'), ' back · ', h('kbd', {}, 'Ctrl+P'), ' print'));
  root.append(view);
}

/* ---------- flashcards ---------- */

/** Sessions are bite-sized: a 60-card due pile arrives 20 at a time. */
const SESSION_CAP = 20;
/** A missed card comes back later in the same session, at most this often. */
const MAX_REQUEUES = 2;

/** What typed mode expects: "nmap · -sS" becomes "nmap -sS". */
function typeTarget(card: Card): string {
  return card.front.replace(' · ', ' ');
}

function startFlashcards(
  root: HTMLElement,
  store: Store,
  tag: string | null,
  reversed = false,
  typed = false,
): void {
  const deck = buildDeck(store.state.notes);
  const order = sessionOrder(deck, store.state.cards, Date.now(), tag).slice(0, SESSION_CAP);
  let index = 0;
  let revealed = false;
  let got = 0;
  let missed = 0;
  let typedGiven = '';
  let grading = false; // true during the grade confirm→advance window
  const firstTried = new Set<string>();
  const missedCards: Card[] = [];
  const requeues = new Map<string, number>();
  const history: { undo: ReviewUndo; gotIt: boolean; first: boolean; pushedRequeue: boolean }[] = [];

  clear(root);
  // data-hold: a background note write must not tear down an active session
  const container = h('div', { className: 'view flash', 'data-hold': '' });
  root.append(container);
  // Release the hold before any navigation out of the session
  const leave = (go: () => void) => {
    container.removeAttribute('data-hold');
    go();
  };

  // true only for a freshly-arrived card, so the entrance animation (cardIn)
  // plays on arrival and NOT on every reveal/grade re-render.
  let entering = true;
  let flipping = false;

  const render = () => {
    clear(container);
    if (index >= order.length) {
      const remaining = dueCount(deck, store.state.cards, Date.now(), tag);
      container.append(
        h(
          'div',
          { className: 'flashcard enter' },
          h('div', { className: 'front' }, 'Session done'),
          h(
            'div',
            { className: 'exitline mono' },
            missed === 0
              ? h('span', { className: 'exit-ok' }, '$ review: exit 0')
              : h('span', { className: 'exit-err' }, `$ review: exit 1 · ${missed} to retry`),
          ),
          h(
            'div',
            { className: 'answer', style: 'text-align:center;' },
            `${got} got it · ${missed} missed`,
            missedCards.length > 0
              ? h(
                  'div',
                  { className: 'recap' },
                  h('div', { className: 'recap-label' }, 'Worth another look:'),
                  ...missedCards.map((c) =>
                    h(
                      'button',
                      { className: 'recaprow mono', onclick: () => store.go({ view: 'note', id: c.noteId }) },
                      c.front,
                    ),
                  ),
                )
              : null,
            remaining > 0
              ? h('div', { className: 'hint', style: 'margin-top:6px;' }, `${remaining} ${remaining === 1 ? 'card' : 'cards'} still due. Go again for the next batch.`)
              : null,
          ),
        ),
        h(
          'div',
          { className: 'controls' },
          h('button', { className: 'btn primary', onclick: () => leave(() => startFlashcards(root, store, tag, reversed, typed)) }, remaining > 0 ? `Next ${Math.min(remaining, SESSION_CAP)}` : 'Again'),
          h('button', { className: 'btn ghost', onclick: () => leave(() => store.go({ view: 'study' })) }, 'Back to study'),
        ),
      );
      (container.querySelector('.btn.primary') as HTMLElement | null)?.focus({ preventScroll: true });
      return;
    }

    const card = order[index];
    const modeTag = typed ? '  typed' : reversed ? '  reversed' : '';
    // Entrance animation only on a fresh card; flip only on the reveal frame
    const cardClass =
      'flashcard' + (entering ? ' enter' : '') + (flipping ? ' flipping' : '');
    entering = false;
    flipping = false;
    container.append(
      h(
        'div',
        { className: 'progress' },
        h('span', {}, `${index + 1} / ${order.length}${tag ? `  #${tag}` : ''}${modeTag}`),
        h('span', {}, `${got} ✓  ${missed} ✗`),
      ),
      h(
        'div',
        {
          className: cardClass,
          // Only an interactive control before reveal; inert content after
          role: revealed ? undefined : 'button',
          ariaLabel: revealed ? undefined : 'Reveal answer',
          onclick: () => { if (!typed) reveal(); },
        },
        // Glow only on command fronts; a reversed/typed front is prose (no glow)
        h('div', { className: `front${reversed ? '' : ' cmd'}` }, reversed ? card.back : card.front),
        revealed ? answer(card) : typed ? typedPrompt() : null,
      ),
      h(
        'div',
        { className: 'controls' },
        revealed
          ? h('div', { style: 'display:contents' },
              h(
                'button',
                { className: `btn missed${suggested() === false ? ' suggested' : ''}`, onclick: () => grade(false) },
                icon('close', 14),
                `Missed · ${nextIntervalLabel(store.state.cards, card.refId, false)}`,
              ),
              h(
                'button',
                { className: `btn got${suggested() === true ? ' suggested' : ''}`, onclick: () => grade(true) },
                icon('check', 14),
                `Got it · ${nextIntervalLabel(store.state.cards, card.refId, true)}`,
              ),
            )
          : typed
            ? null
            : h('button', { className: 'btn primary', onclick: () => reveal() }, 'Reveal'),
      ),
      hintLine(),
    );
    // Focus management: typed input, else the primary control, so the ring tracks
    if (typed && !revealed) {
      (container.querySelector('.typedinput') as HTMLInputElement | null)?.focus();
    } else if (revealed) {
      (container.querySelector('.btn.got') as HTMLElement | null)?.focus({ preventScroll: true });
      // An exact typed match earns a static green ring (match-ok, not graded-got,
      // so grade() can still animate its own confirm on top without colliding)
      if (typed && diffAnswer(typeTarget(order[index]), typedGiven).correct) {
        container.querySelector('.flashcard')?.classList.add('match-ok');
      }
    } else {
      (container.querySelector('.btn.primary') as HTMLElement | null)?.focus({ preventScroll: true });
    }
  };

  const hintLine = () => {
    const hint = h('p', { className: 'kbdhint' });
    if (typed && !revealed) {
      hint.append(h('kbd', {}, 'Enter'), ' check · ');
    } else if (!revealed) {
      hint.append(h('kbd', {}, 'Space'), ' reveal · ');
    } else {
      hint.append(h('kbd', {}, '1'), ' missed · ', h('kbd', {}, '2'), ' got it · ');
    }
    hint.append(
      h('kbd', {}, 'u'), ' undo · ',
      h('kbd', {}, 's'), ' suspend · ',
      h('kbd', {}, 'e'), ' edit note · ',
      h('kbd', {}, 'Esc'), ' quit',
    );
    return hint;
  };

  /** Typed mode: a $-prompt input in place of the reveal button. */
  const typedPrompt = () => {
    const input = h('input', {
      className: 'typedinput mono',
      placeholder: 'type the command',
      ariaLabel: 'Type the command',
      autocomplete: 'off',
      spellcheck: false,
      onkeydown: (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          typedGiven = (e.target as HTMLInputElement).value;
          reveal();
        }
        e.stopPropagation();
      },
    }) as HTMLInputElement;
    return h('div', { className: 'typedrow' }, h('span', { className: 'dollar' }, '$'), input);
  };

  /** In typed mode the diff suggests a grade; buttons stay final. */
  const suggested = (): boolean | null => {
    if (!typed || !revealed) return null;
    return diffAnswer(typeTarget(order[index]), typedGiven).correct;
  };

  const answer = (card: Card) => {
    const el = h('div', { className: 'answer' });
    if (typed) {
      const diff = diffAnswer(typeTarget(card), typedGiven);
      const diffLine = h('div', { className: 'typeddiff mono' });
      for (const t of diff.tokens) {
        diffLine.append(h('span', { className: `dt ${t.state}` }, t.text), ' ');
      }
      el.append(
        diffLine,
        h('div', { className: 'hint', style: 'margin-bottom:8px;' }, diff.correct ? 'Exact match' : `You typed: ${typedGiven.trim() || '(nothing)'}`),
        card.back,
      );
    } else {
      el.append(reversed ? card.front : card.back);
    }
    if (card.example) el.append(codeline(card.example));
    return el;
  };

  const reveal = () => {
    if (revealed) return;
    revealed = true;
    // Re-render without the entrance animation; the card tips (flip) instead
    flipping = !prefersReducedMotion();
    render();
  };

  const grade = (gotIt: boolean) => {
    if (grading || !revealed) return; // guard against key-mash double-grade
    grading = true;
    const card = order[index];
    const first = !firstTried.has(card.refId);
    firstTried.add(card.refId);
    if (first) {
      if (gotIt) got++;
      else {
        missed++;
        missedCards.push(card);
      }
    }
    // Missed cards return later in the same session: end on a success
    let pushedRequeue = false;
    if (!gotIt && (requeues.get(card.refId) ?? 0) < MAX_REQUEUES) {
      requeues.set(card.refId, (requeues.get(card.refId) ?? 0) + 1);
      order.push(card);
      pushedRequeue = true;
    }
    history.push({ undo: captureUndo(store.state.cards, card.refId), gotIt, first, pushedRequeue });
    void store.reviewCard(card.refId, gotIt);

    const advance = () => {
      index++;
      revealed = false;
      typedGiven = '';
      entering = true;
      grading = false;
      render();
    };
    // Confirm the grade with a beat (got = green settle, missed = red shake),
    // then advance. Reduced-motion / missing element takes the sync path.
    const cardEl = container.querySelector('.flashcard') as HTMLElement | null;
    if (!cardEl || prefersReducedMotion()) {
      advance();
      return;
    }
    cardEl.classList.remove('match-ok'); // avoid stacking with the typed-preview ring
    cardEl.classList.add(gotIt ? 'graded-got' : 'graded-missed');
    let advanced = false;
    const once = () => {
      if (advanced) return;
      advanced = true;
      advance();
    };
    cardEl.addEventListener('animationend', once, { once: true });
    setTimeout(once, gotIt ? 170 : 250); // fallback if animationend is missed
  };

  const undoGrade = () => {
    if (grading) return;
    const last = history.pop();
    if (!last) return;
    if (last.pushedRequeue) order.pop();
    if (last.first) {
      firstTried.delete(last.undo.refId);
      if (last.gotIt) got--;
      else {
        missed--;
        const at = missedCards.findIndex((c) => c.refId === last.undo.refId);
        if (at !== -1) missedCards.splice(at, 1);
      }
    }
    void store.undoReview(last.undo);
    index--;
    revealed = true;
    entering = true;
    render();
    toast('Grade undone');
  };

  const suspend = () => {
    if (grading) return;
    const card = order[index];
    void store.suspendCard(card.refId);
    // Remove this card (and any queued retries) from the rest of the session
    for (let i = order.length - 1; i > index; i--) {
      if (order[i].refId === card.refId) order.splice(i, 1);
    }
    index++;
    revealed = false;
    typedGiven = '';
    entering = true;
    render();
    toast(`Suspended ${card.front}`, 'ok', {
      label: 'Undo',
      run: () => void store.suspendCard(card.refId).then(() => toast('Back in rotation')),
    });
  };

  const onKey = (e: KeyboardEvent) => {
    if (!container.isConnected) {
      document.removeEventListener('keydown', onKey);
      return;
    }
    if (inField(e) && e.key !== 'Escape') return;
    if (index >= order.length) {
      if (e.key === 'Escape') leave(() => store.go({ view: 'study' }));
      return;
    }
    if (e.key === ' ' && !typed) {
      // Space reveals, then becomes "Got it" (Anki's same-key rhythm) so the
      // focused button is never a dead key
      e.preventDefault();
      if (!revealed) reveal();
      else {
        pressEcho(container.querySelector('.btn.got'));
        grade(true);
      }
    } else if (e.key === '1' && revealed) {
      pressEcho(container.querySelector('.btn.missed'));
      grade(false);
    } else if (e.key === '2' && revealed) {
      pressEcho(container.querySelector('.btn.got'));
      grade(true);
    } else if (e.key === 'u' && history.length > 0) undoGrade();
    else if (e.key === 's') suspend();
    else if (e.key === 'e') leave(() => store.go({ view: 'note', id: order[index].noteId }));
    else if (e.key === 'Escape') leave(() => store.go({ view: 'study' }));
  };
  document.addEventListener('keydown', onKey);

  render();
}
