import { describe, expect, it } from 'vitest';
import { createEntry, createNote } from './notes';
import {
  BOX_INTERVALS,
  applyUndo,
  bestDay,
  bumpLog,
  dayKey,
  heatCells,
  pruneLog,
  streak,
  boxCounts,
  buildDeck,
  captureUndo,
  diffAnswer,
  dueCount,
  dueForecast,
  nextIntervalLabel,
  normalizeCmd,
  pruneStates,
  review,
  sessionOrder,
  toggleSuspend,
  troubleCards,
  unsuspendAll,
} from './study';
import type { CardState, Note } from './types';

const DAY = 24 * 60 * 60 * 1000;

function fixture(): Note[] {
  const nmap = createNote({ term: 'nmap', definition: 'scanner', tags: ['networking'] }, 1, 'n1');
  nmap.entries.push(createEntry({ title: '-sS', body: 'SYN scan' }, 2, 'e1'));
  const chmod = createNote({ term: 'chmod', definition: 'perms', tags: ['perms'] }, 3, 'n2');
  return [nmap, chmod];
}

describe('buildDeck', () => {
  it('makes one card per note plus one per entry', () => {
    const deck = buildDeck(fixture());
    expect(deck.map((c) => c.front)).toEqual(['nmap', 'nmap · -sS', 'chmod']);
    expect(deck[1].tags).toEqual(['networking']);
  });
});

describe('review', () => {
  it('got-it promotes and schedules by box interval', () => {
    let states: CardState[] = [];
    states = review(states, 'n1', true, 1000);
    expect(states[0]).toEqual({ refId: 'n1', box: 2, dueAt: 1000 + BOX_INTERVALS[2] });
    states = review(states, 'n1', true, 2000);
    expect(states[0]).toEqual({ refId: 'n1', box: 3, dueAt: 2000 + BOX_INTERVALS[3] });
    // box 3 is the ceiling
    states = review(states, 'n1', true, 3000);
    expect(states[0].box).toBe(3);
  });

  it('missed resets to box 1, due immediately, and counts the lapse', () => {
    let states = review([], 'n1', true, 1000);
    states = review(states, 'n1', false, 5000);
    expect(states[0]).toEqual({ refId: 'n1', box: 1, dueAt: 5000, lapses: 1 });
  });
});

describe('sessionOrder', () => {
  it('puts due cards first, lowest box leading; unseen cards are due', () => {
    const deck = buildDeck(fixture());
    const now = 10 * DAY;
    // n1 reviewed and promoted to box 3 (not due), e1 missed (box 1, due), n2 never seen
    let states = review([], 'n1', true, now - 1);
    states = review(states, 'n1', true, now - 1);
    states = review(states, 'e1', false, now - 1);
    const order = sessionOrder(deck, states, now).map((c) => c.refId);
    expect(order.slice(0, 2).sort()).toEqual(['e1', 'n2']);
    expect(order[2]).toBe('n1');
  });

  it('filters by tag', () => {
    const deck = buildDeck(fixture());
    const order = sessionOrder(deck, [], 0, 'perms');
    expect(order.map((c) => c.refId)).toEqual(['n2']);
  });

  it('shuffles within a box but never across box boundaries', () => {
    const deck = buildDeck(fixture());
    // n1 and e1 in box 2 (due), n2 unseen in box 1 (due)
    let states = review([], 'n1', true, 0);
    states = review(states, 'e1', true, 0);
    const now = 3 * DAY;
    // Any rng: box 1 (n2) always leads, box 2 pair follows in some order
    for (const r of [0, 0.5, 0.99]) {
      const order = sessionOrder(deck, states, now, null, () => r).map((c) => c.refId);
      expect(order[0]).toBe('n2');
      expect(order.slice(1).sort()).toEqual(['e1', 'n1']);
    }
  });
});

describe('boxCounts', () => {
  it('splits the deck into unseen / learning / known / suspended', () => {
    const deck = buildDeck(fixture()); // n1, e1, n2
    let states = review([], 'n1', true, 0); // box 2 -> learning
    states = review(states, 'e1', true, 0);
    states = review(states, 'e1', true, 0); // box 3 -> known
    expect(boxCounts(deck, states)).toEqual({ unseen: 1, learning: 1, known: 1, suspended: 0 });
    expect(boxCounts(deck, toggleSuspend(states, 'e1')).suspended).toBe(1);
  });
});

describe('suspend', () => {
  it('suspended cards leave sessions and counts; toggle and unsuspendAll restore', () => {
    const deck = buildDeck(fixture());
    let states = toggleSuspend([], 'n2');
    expect(sessionOrder(deck, states, 0).map((c) => c.refId)).not.toContain('n2');
    expect(dueCount(deck, states, 0)).toBe(2);
    states = toggleSuspend(states, 'n2'); // toggle back keeps box
    expect(dueCount(deck, states, 0)).toBe(3);
    expect(unsuspendAll(toggleSuspend(states, 'n1')).some((s) => s.suspended)).toBe(false);
  });
});

describe('undo review', () => {
  it('restores prior state including never-reviewed', () => {
    let states = review([], 'n1', true, 100);
    const undo = captureUndo(states, 'n1');
    states = review(states, 'n1', false, 200); // lapse
    states = applyUndo(states, undo);
    expect(states.find((s) => s.refId === 'n1')).toEqual({ refId: 'n1', box: 2, dueAt: 100 + BOX_INTERVALS[2] });

    const fresh = captureUndo([], 'n2'); // never reviewed
    expect(applyUndo(review([], 'n2', false, 5), fresh)).toEqual([]);
  });
});

describe('lapses and trouble cards', () => {
  it('counts misses and surfaces cards over the threshold', () => {
    const deck = buildDeck(fixture());
    let states: ReturnType<typeof review> = [];
    for (let i = 0; i < 4; i++) states = review(states, 'e1', false, i);
    states = review(states, 'e1', true, 10); // a success keeps the lapse count
    expect(states.find((s) => s.refId === 'e1')?.lapses).toBe(4);
    expect(troubleCards(deck, states, 4).map((c) => c.refId)).toEqual(['e1']);
    expect(troubleCards(deck, states, 5)).toEqual([]);
  });
});

describe('nextIntervalLabel / dueForecast', () => {
  it('labels the schedule a grade would produce', () => {
    const states = review([], 'n1', true, 0); // box 2
    expect(nextIntervalLabel(states, 'n1', true)).toBe('7d');
    expect(nextIntervalLabel(states, 'n1', false)).toBe('now');
    expect(nextIntervalLabel(states, 'unseen', true)).toBe('2d');
  });

  it('buckets due load by now / tomorrow / week', () => {
    const deck = buildDeck(fixture()); // 3 cards
    let states = review([], 'n1', true, 0); // due at +2d
    states = review(states, 'e1', true, 0);
    states = review(states, 'e1', true, 0); // due at +7d
    const f = dueForecast(deck, states, 0);
    expect(f).toEqual({ now: 1, tomorrow: 1, week: 3 }); // n2 unseen due now
  });
});

describe('study log', () => {
  it('bumps per local day and prunes past a year', () => {
    const now = Date.UTC(2026, 6, 22, 12); // noon avoids tz edge in day math
    let log = bumpLog({}, now);
    log = bumpLog(log, now);
    expect(log[dayKey(now)]).toBe(2);
    const old = bumpLog(log, now - 400 * DAY);
    expect(pruneLog(old, now)[dayKey(now - 400 * DAY)]).toBeUndefined();
    expect(bestDay(log)).toBe(2);
    expect(bestDay({})).toBe(0);
  });

  it('streak counts consecutive days and survives an empty today', () => {
    const now = Date.UTC(2026, 6, 22, 12);
    const d = (n: number) => dayKey(now - n * DAY);
    expect(streak({}, now)).toBe(0);
    expect(streak({ [d(0)]: 3, [d(1)]: 1, [d(2)]: 2 }, now)).toBe(3);
    // empty today, but yesterday+ intact -> streak still counts
    expect(streak({ [d(1)]: 1, [d(2)]: 2 }, now)).toBe(2);
    // gap breaks it
    expect(streak({ [d(0)]: 1, [d(2)]: 1 }, now)).toBe(1);
  });

  it('heatCells covers weeks*7 days ending today, column-major', () => {
    const now = Date.UTC(2026, 6, 22, 12);
    const log = { [dayKey(now)]: 5 };
    const cols = heatCells(log, now, 12);
    expect(cols).toHaveLength(12);
    expect(cols[0]).toHaveLength(7);
    const last = cols[11][6];
    expect(last.key).toBe(dayKey(now));
    expect(last.count).toBe(5);
    expect(cols[0][0].key).toBe(dayKey(now - 83 * DAY));
  });
});

describe('typed answers', () => {
  it('normalizes prompts and whitespace', () => {
    expect(normalizeCmd('  $  nmap   -sS ')).toBe('nmap -sS');
    expect(normalizeCmd('# chmod 640 f')).toBe('chmod 640 f');
  });

  it('is strict about flags, order, and extras', () => {
    expect(diffAnswer('nmap -sS', 'nmap -sS').correct).toBe(true);
    expect(diffAnswer('nmap -sS', '$ nmap -sS').correct).toBe(true);
    const wrong = diffAnswer('nmap -sS', 'nmap -sV');
    expect(wrong.correct).toBe(false);
    expect(wrong.tokens).toEqual([
      { text: 'nmap', state: 'ok' },
      { text: '-sS', state: 'wrong' },
    ]);
    expect(diffAnswer('nmap -sS', 'nmap').tokens[1].state).toBe('missing');
    expect(diffAnswer('nmap', 'nmap -sS').tokens[1]).toEqual({ text: '-sS', state: 'extra' });
  });
});

describe('dueCount / pruneStates', () => {
  it('counts due cards and prunes orphaned states', () => {
    const deck = buildDeck(fixture());
    let states = review([], 'n1', true, 0); // due at +2 days
    expect(dueCount(deck, states, 0)).toBe(2); // e1 + n2 unseen
    expect(dueCount(deck, states, 3 * DAY)).toBe(3);

    states = [...states, { refId: 'ghost', box: 1, dueAt: 0 }];
    expect(pruneStates(states, deck).map((s) => s.refId)).toEqual(['n1']);
  });
});
