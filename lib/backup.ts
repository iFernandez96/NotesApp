/**
 * Backup export/import. Pure logic, no browser APIs.
 *
 * A backup is a JSON file with notes and card states. The API key is never
 * included. Import merges: existing data is kept, incoming notes win only
 * when they are newer than the local copy of the same note.
 */
import { SCHEMA_VERSION } from './types';
import type { CardState, Entry, Note, Source } from './types';

/** Validate an optional {url,title} source from an untrusted backup. */
function cleanSource(s: any): Source | undefined {
  return s && typeof s.url === 'string' && s.url
    ? { url: s.url, title: typeof s.title === 'string' ? s.title : '' }
    : undefined;
}

export interface Backup {
  notes: Note[];
  cards: CardState[];
}

export function serializeBackup(notes: Note[], cards: CardState[], exportedAt: number): string {
  return JSON.stringify(
    { app: 'linux-notes', schemaVersion: SCHEMA_VERSION, exportedAt, notes, cards },
    null,
    2,
  );
}

/** Parse and validate a backup file. Throws with a readable message on junk. */
export function parseBackup(json: string): Backup {
  let raw: any;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('Not a JSON file');
  }
  if (!raw || !Array.isArray(raw.notes)) {
    throw new Error('Not a Linux Notes backup (missing notes)');
  }
  const notes = raw.notes.filter(isNote).map(cleanNote);
  if (notes.length === 0 && raw.notes.length > 0) {
    throw new Error('Backup contains no valid notes');
  }
  const cards = Array.isArray(raw.cards) ? raw.cards.filter(isCard) : [];
  return { notes, cards };
}

function isNote(n: any): boolean {
  return n && typeof n.id === 'string' && n.id && typeof n.term === 'string' && n.term;
}

function isCard(c: any): c is CardState {
  return (
    c &&
    typeof c.refId === 'string' &&
    (c.box === 1 || c.box === 2 || c.box === 3) &&
    typeof c.dueAt === 'number'
  );
}

/** Coerce optional fields so a hand-edited backup cannot break the app. */
function cleanNote(n: any): Note {
  const entries: Entry[] = (Array.isArray(n.entries) ? n.entries : [])
    .filter((e: any) => e && typeof e.id === 'string' && typeof e.title === 'string')
    .map((e: any) => ({
      id: e.id,
      title: e.title,
      body: typeof e.body === 'string' ? e.body : '',
      example: typeof e.example === 'string' && e.example ? e.example : undefined,
      source: cleanSource(e.source),
      addedAt: typeof e.addedAt === 'number' ? e.addedAt : 0,
    }));
  return {
    id: n.id,
    term: n.term,
    definition: typeof n.definition === 'string' ? n.definition : '',
    example: typeof n.example === 'string' && n.example ? n.example : undefined,
    tags: Array.isArray(n.tags) ? n.tags.filter((t: any) => typeof t === 'string') : [],
    entries,
    source: cleanSource(n.source),
    pinned: typeof n.pinned === 'boolean' ? n.pinned : undefined,
    entrySort: n.entrySort === 'alpha' || n.entrySort === 'added' ? n.entrySort : undefined,
    createdAt: typeof n.createdAt === 'number' ? n.createdAt : 0,
    updatedAt: typeof n.updatedAt === 'number' ? n.updatedAt : 0,
  };
}

/**
 * Merge imported notes into existing ones. Same id: the newer copy wins.
 * New ids append after existing notes.
 */
export function mergeNotes(existing: Note[], imported: Note[]): Note[] {
  const byId = new Map(existing.map((n) => [n.id, n]));
  const merged = existing.map((n) => {
    const inc = imported.find((i) => i.id === n.id);
    return inc && inc.updatedAt > n.updatedAt ? inc : n;
  });
  return [...merged, ...imported.filter((i) => !byId.has(i.id))];
}

/** Merge card states: existing progress is kept, missing refIds are added. */
export function mergeCards(existing: CardState[], imported: CardState[]): CardState[] {
  const have = new Set(existing.map((c) => c.refId));
  return [...existing, ...imported.filter((c) => !have.has(c.refId))];
}
