/**
 * Pure note logic: create, append, match, search. No browser APIs — fully
 * unit-testable. Persistence lives in lib/storage.ts.
 */
import type { Entry, NewEntryInput, NewNoteInput, Note } from './types';

export function createNote(input: NewNoteInput, now: number, id: string): Note {
  return {
    id,
    term: input.term.trim(),
    definition: input.definition.trim(),
    example: input.example?.trim() || undefined,
    tags: normalizeTags(input.tags),
    entries: [],
    source: input.source,
    createdAt: now,
    updatedAt: now,
  };
}

export function createEntry(input: NewEntryInput, now: number, id: string): Entry {
  return {
    id,
    title: input.title.trim(),
    body: input.body.trim(),
    example: input.example?.trim() || undefined,
    source: input.source,
    addedAt: now,
  };
}

export function appendEntry(note: Note, entry: Entry, now: number): Note {
  return { ...note, entries: [...note.entries, entry], updatedAt: now };
}

/**
 * Edit an entry in place, preserving its id and addedAt so flashcard
 * progress (keyed by entry id) survives the edit.
 */
export function updateEntry(note: Note, entryId: string, input: NewEntryInput, now: number): Note {
  return {
    ...note,
    entries: note.entries.map((e) =>
      e.id === entryId
        ? {
            ...e,
            title: input.title.trim(),
            body: input.body.trim(),
            example: input.example?.trim() || undefined,
          }
        : e,
    ),
    updatedAt: now,
  };
}

/** Display order for a note's entries. Never mutates stored order. */
export function sortEntries(entries: Entry[], mode: Note['entrySort']): Entry[] {
  if (mode !== 'alpha') return entries;
  return [...entries].sort((a, b) => a.title.localeCompare(b.title));
}

/** Rename a tag across all notes. No updatedAt bump: housekeeping, not editing. */
export function renameTag(notes: Note[], from: string, to: string): Note[] {
  const src = from.trim().toLowerCase().replace(/^#/, '');
  const dst = to.trim().toLowerCase().replace(/^#/, '');
  if (!src || !dst || src === dst) return notes;
  return notes.map((n) =>
    n.tags.includes(src) ? { ...n, tags: normalizeTags(n.tags.map((t) => (t === src ? dst : t))) } : n,
  );
}

/** Whole note as markdown, for pasting into writeups and study guides. */
export function noteToMarkdown(note: Note): string {
  const lines: string[] = [`# ${note.term}`, ''];
  if (note.definition) lines.push(note.definition, '');
  if (note.example) lines.push('```sh', note.example, '```', '');
  if (note.entries.length > 0) {
    lines.push('## Options & notes', '');
    for (const e of note.entries) {
      lines.push(`- **${e.title}** ${e.body}`.trimEnd());
      if (e.example) lines.push('', '  ```sh', ...e.example.split('\n').map((l) => `  ${l}`), '  ```', '');
    }
    if (lines[lines.length - 1] !== '') lines.push('');
  }
  if (note.tags.length > 0) lines.push(`Tags: ${note.tags.map((t) => `\`${t}\``).join(' ')}`);
  if (note.source) lines.push(`Source: ${note.source.url}`);
  return `${lines.join('\n').trim()}\n`;
}

export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase().replace(/^#/, '');
    if (tag) seen.add(tag);
  }
  return [...seen];
}

/** Canonical form of a term for matching: lowercase, collapsed whitespace. */
export function normalizeTerm(term: string): string {
  return term.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Find an existing note the typed term should append to.
 * Exact normalized match, or the typed term is the note term's first word
 * ("nmap -sS" while typing matches the "nmap" note).
 */
export function findAppendTarget(notes: Note[], term: string): Note | undefined {
  const q = normalizeTerm(term);
  if (!q) return undefined;
  const exact = notes.find((n) => normalizeTerm(n.term) === q);
  if (exact) return exact;
  const firstWord = q.split(' ')[0];
  return notes.find((n) => normalizeTerm(n.term) === firstWord);
}

/** Case-insensitive substring search across term, definition, tags, entries. */
export function searchNotes(notes: Note[], query: string): Note[] {
  const q = query.trim().toLowerCase();
  if (!q) return sortByUpdated(notes);
  const words = q.split(/\s+/);
  return sortByUpdated(
    notes.filter((note) => {
      const haystack = [
        note.term,
        note.definition,
        note.example ?? '',
        note.tags.join(' '),
        ...note.entries.flatMap((e) => [e.title, e.body, e.example ?? '']),
      ]
        .join('\n')
        .toLowerCase();
      return words.every((w) => haystack.includes(w));
    }),
  );
}

export function filterByTag(notes: Note[], tag: string | null): Note[] {
  if (!tag) return notes;
  return notes.filter((n) => n.tags.includes(tag));
}

export function allTags(notes: Note[]): string[] {
  const counts = new Map<string, number>();
  for (const note of notes)
    for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

/** Pinned notes first, then most recently updated. */
export function sortByUpdated(notes: Note[]): Note[] {
  return [...notes].sort(
    (a, b) => Number(b.pinned ?? false) - Number(a.pinned ?? false) || b.updatedAt - a.updatedAt,
  );
}
