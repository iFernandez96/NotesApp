/**
 * Leitner-lite flashcard scheduling. Pure logic, no browser APIs.
 *
 * Three boxes: got-it promotes a card one box, missed resets it to box 1.
 * Box 1 is due immediately, box 2 after 2 days, box 3 after 7 days.
 */
import type { CardState, Note } from './types';

const DAY = 24 * 60 * 60 * 1000;
export const BOX_INTERVALS: Record<CardState['box'], number> = {
  1: 0,
  2: 2 * DAY,
  3: 7 * DAY,
};

export interface Card {
  refId: string;
  noteId: string;
  front: string;
  back: string;
  example?: string;
  tags: string[];
}

/** Build the full card deck from notes: one card per note, one per entry. */
export function buildDeck(notes: Note[]): Card[] {
  const deck: Card[] = [];
  for (const note of notes) {
    deck.push({
      refId: note.id,
      noteId: note.id,
      front: note.term,
      back: note.definition,
      example: note.example,
      tags: note.tags,
    });
    for (const entry of note.entries) {
      deck.push({
        refId: entry.id,
        noteId: note.id,
        front: `${note.term} · ${entry.title}`,
        // tldr-imported entries have no body; the example IS the answer
        back: entry.body || entry.example || '',
        example: entry.example,
        tags: note.tags,
      });
    }
  }
  return deck;
}

export function getState(states: CardState[], refId: string): CardState {
  return states.find((s) => s.refId === refId) ?? { refId, box: 1, dueAt: 0 };
}

export function isDue(state: CardState, now: number): boolean {
  return state.dueAt <= now;
}

function isSuspended(states: CardState[], refId: string): boolean {
  return states.find((s) => s.refId === refId)?.suspended === true;
}

/** Suspend or resume a card. Suspended cards keep their box but skip sessions. */
export function toggleSuspend(states: CardState[], refId: string): CardState[] {
  const prev = getState(states, refId);
  const { suspended: _drop, ...bare } = prev;
  const next: CardState = prev.suspended ? bare : { ...prev, suspended: true };
  return [...states.filter((s) => s.refId !== refId), next];
}

export function unsuspendAll(states: CardState[]): CardState[] {
  return states.map(({ suspended: _drop, ...rest }) => rest);
}

/** Suspended cards that still exist in the deck (orphaned states don't count). */
export function suspendedCount(deck: Card[], states: CardState[]): number {
  const ids = new Set(deck.map((c) => c.refId));
  return states.filter((s) => s.suspended && ids.has(s.refId)).length;
}

/** In-place Fisher-Yates. rng injectable so tests stay deterministic. */
function shuffle<T>(arr: T[], rng: () => number): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Cards for a study session: due cards first (lowest box first, so missed
 * material leads), then not-yet-due cards as overflow practice. Order within
 * a box is shuffled so the sequence itself cannot be memorized.
 */
export function sessionOrder(
  deck: Card[],
  states: CardState[],
  now: number,
  tag?: string | null,
  rng: () => number = Math.random,
): Card[] {
  const pool = (tag ? deck.filter((c) => c.tags.includes(tag)) : deck).filter(
    (c) => !isSuspended(states, c.refId),
  );
  const withState = pool.map((card) => ({ card, state: getState(states, card.refId) }));
  const due = withState.filter(({ state }) => isDue(state, now));
  const rest = withState.filter(({ state }) => !isDue(state, now));
  const byBox: Record<CardState['box'], typeof due> = { 1: [], 2: [], 3: [] };
  for (const item of due) byBox[item.state.box].push(item);
  const ordered = [...shuffle(byBox[1], rng), ...shuffle(byBox[2], rng), ...shuffle(byBox[3], rng)];
  rest.sort((a, b) => a.state.dueAt - b.state.dueAt);
  return [...ordered, ...rest].map(({ card }) => card);
}

export function nextBox(prev: CardState, gotIt: boolean): CardState['box'] {
  return gotIt ? (Math.min(prev.box + 1, 3) as CardState['box']) : 1;
}

export function review(states: CardState[], refId: string, gotIt: boolean, now: number): CardState[] {
  const prev = getState(states, refId);
  const box = nextBox(prev, gotIt);
  const next: CardState = { refId, box, dueAt: now + BOX_INTERVALS[box] };
  const lapses = (prev.lapses ?? 0) + (gotIt ? 0 : 1);
  if (lapses > 0) next.lapses = lapses;
  return [...states.filter((s) => s.refId !== refId), next];
}

/** What grading this card would schedule: 'now', '2d', or '7d'. */
export function nextIntervalLabel(states: CardState[], refId: string, gotIt: boolean): string {
  const box = nextBox(getState(states, refId), gotIt);
  return { 1: 'now', 2: '2d', 3: '7d' }[box];
}

export interface ReviewUndo {
  refId: string;
  prev: CardState | null; // null = card had never been reviewed
}

/** Snapshot a card's state so a fat-fingered grade can be reverted. */
export function captureUndo(states: CardState[], refId: string): ReviewUndo {
  return { refId, prev: states.find((s) => s.refId === refId) ?? null };
}

export function applyUndo(states: CardState[], undo: ReviewUndo): CardState[] {
  const without = states.filter((s) => s.refId !== undo.refId);
  return undo.prev ? [...without, undo.prev] : without;
}

/** Cards missed often enough that the card itself probably needs a rewrite. */
export function troubleCards(deck: Card[], states: CardState[], threshold = 4): Card[] {
  const byId = new Map(states.map((s) => [s.refId, s]));
  return deck
    .filter((c) => (byId.get(c.refId)?.lapses ?? 0) >= threshold)
    .sort((a, b) => (byId.get(b.refId)?.lapses ?? 0) - (byId.get(a.refId)?.lapses ?? 0));
}

export interface DueForecast {
  now: number;
  tomorrow: number;
  week: number;
}

/** How many cards are due now, by tomorrow, and within the week. */
export function dueForecast(deck: Card[], states: CardState[], now: number): DueForecast {
  const f: DueForecast = { now: 0, tomorrow: 0, week: 0 };
  for (const card of deck) {
    const s = getState(states, card.refId);
    if (s.suspended) continue;
    if (s.dueAt <= now) f.now++;
    if (s.dueAt <= now + DAY) f.tomorrow++;
    if (s.dueAt <= now + 7 * DAY) f.week++;
  }
  return f;
}

/* ---------- daily review log (heatmap + personal best) ---------- */

/** Reviews per local day, keyed YYYY-MM-DD. Aggregate only, no per-card events. */
export type StudyLog = Record<string, number>;

/** Local-timezone day key: a 5pm review belongs to today, not UTC-tomorrow. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function bumpLog(log: StudyLog, ts: number): StudyLog {
  const key = dayKey(ts);
  return pruneLog({ ...log, [key]: (log[key] ?? 0) + 1 }, ts);
}

/** Keep roughly a year so the log can never grow unbounded. */
export function pruneLog(log: StudyLog, ts: number): StudyLog {
  const cutoff = dayKey(ts - 370 * DAY);
  const kept: StudyLog = {};
  for (const [key, n] of Object.entries(log)) if (key >= cutoff) kept[key] = n;
  return kept;
}

export function bestDay(log: StudyLog): number {
  return Object.values(log).reduce((a, b) => Math.max(a, b), 0);
}

/**
 * Consecutive days studied ending today (or yesterday, so the streak is intact
 * until a full day is missed). Counts back while each day has at least 1 review.
 */
export function streak(log: StudyLog, now: number): number {
  let count = 0;
  // Allow today to be empty without breaking a streak earned through yesterday
  let start = (log[dayKey(now)] ?? 0) > 0 ? 0 : 1;
  for (let d = start; ; d++) {
    if ((log[dayKey(now - d * DAY)] ?? 0) > 0) count++;
    else break;
  }
  return count;
}

export interface HeatCell {
  key: string;
  count: number;
}

/**
 * Cells for a GitHub-style heatmap: `weeks` columns of 7 days, oldest first,
 * ending today. Column-major so the UI can render week columns directly.
 */
export function heatCells(log: StudyLog, now: number, weeks = 12): HeatCell[][] {
  // Last cell = today; each column starts weeks back, aligned to today - (7w-1)
  const days = weeks * 7;
  const cols: HeatCell[][] = [];
  for (let w = 0; w < weeks; w++) {
    const col: HeatCell[] = [];
    for (let d = 0; d < 7; d++) {
      const offset = days - 1 - (w * 7 + d);
      const key = dayKey(now - offset * DAY);
      col.push({ key, count: log[key] ?? 0 });
    }
    cols.push(col);
  }
  return cols;
}

/* ---------- typed-answer mode ---------- */

/** Canonical command form: trimmed, collapsed whitespace, no shell prompt. */
export function normalizeCmd(s: string): string {
  return s.trim().replace(/^[$#]\s*/, '').replace(/\s+/g, ' ');
}

export interface DiffToken {
  text: string;
  state: 'ok' | 'wrong' | 'missing' | 'extra';
}

/**
 * Position-wise token diff of a typed answer against the expected command.
 * Deliberately strict: -sV is not -sS, order matters. Exactness is the point.
 */
export function diffAnswer(expected: string, given: string): { correct: boolean; tokens: DiffToken[] } {
  const want = normalizeCmd(expected).split(' ').filter(Boolean);
  const got = normalizeCmd(given).split(' ').filter(Boolean);
  const tokens: DiffToken[] = want.map((w, i) => ({
    text: w,
    state: got[i] === undefined ? 'missing' : got[i] === w ? 'ok' : 'wrong',
  }));
  for (const extra of got.slice(want.length)) tokens.push({ text: extra, state: 'extra' });
  return { correct: tokens.every((t) => t.state === 'ok'), tokens };
}

/** Drop states whose card no longer exists (note/entry deleted). */
export function pruneStates(states: CardState[], deck: Card[]): CardState[] {
  const ids = new Set(deck.map((c) => c.refId));
  return states.filter((s) => ids.has(s.refId));
}

export interface BoxCounts {
  unseen: number;
  learning: number;
  known: number;
  suspended: number;
}

/** Deck progress: never seen / box 1-2 / box 3 / suspended. */
export function boxCounts(deck: Card[], states: CardState[]): BoxCounts {
  const byId = new Map(states.map((s) => [s.refId, s]));
  const counts: BoxCounts = { unseen: 0, learning: 0, known: 0, suspended: 0 };
  for (const card of deck) {
    const s = byId.get(card.refId);
    if (s?.suspended) counts.suspended++;
    else if (!s) counts.unseen++;
    else if (s.box === 3) counts.known++;
    else counts.learning++;
  }
  return counts;
}

export function dueCount(deck: Card[], states: CardState[], now: number, tag?: string | null): number {
  const pool = tag ? deck.filter((c) => c.tags.includes(tag)) : deck;
  return pool.filter((c) => {
    const s = getState(states, c.refId);
    return !s.suspended && isDue(s, now);
  }).length;
}
