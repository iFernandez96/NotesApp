import { describe, expect, it } from 'vitest';
import { mergeCards, mergeNotes, parseBackup, serializeBackup } from './backup';
import { createEntry, createNote } from './notes';
import type { CardState, Note } from './types';

function note(id: string, term: string, updatedAt: number): Note {
  const n = createNote({ term, definition: `def of ${term}`, tags: [] }, updatedAt, id);
  return { ...n, updatedAt };
}

describe('serialize / parse round trip', () => {
  it('round-trips notes and cards', () => {
    const notes = [note('n1', 'nmap', 5)];
    notes[0].entries.push(createEntry({ title: '-sS', body: 'SYN scan' }, 6, 'e1'));
    const cards: CardState[] = [{ refId: 'n1', box: 2, dueAt: 100 }];
    const parsed = parseBackup(serializeBackup(notes, cards, 999));
    expect(parsed.notes).toEqual(notes);
    expect(parsed.cards).toEqual(cards);
  });

  it('preserves the explicit added / non-pinned values exactly (round-trip fidelity)', () => {
    const n = note('n1', 'chmod', 4);
    n.entrySort = 'added';
    n.pinned = false;
    expect(parseBackup(serializeBackup([n], [], 1)).notes[0]).toEqual(n);
  });

  it('preserves every optional note/entry field (source, pinned, entrySort)', () => {
    const n = note('n1', 'nmap', 5);
    n.source = { url: 'https://nmap.org', title: 'Nmap' };
    n.pinned = true;
    n.entrySort = 'alpha';
    n.entries.push({
      ...createEntry({ title: '-sS', body: 'SYN scan', example: 'nmap -sS' }, 6, 'e1'),
      source: { url: 'https://x.y', title: 'X' },
    });
    const parsed = parseBackup(serializeBackup([n], [], 1));
    expect(parsed.notes[0]).toEqual(n);
  });

  it('rejects junk', () => {
    expect(() => parseBackup('not json')).toThrow('Not a JSON file');
    expect(() => parseBackup('{"foo":1}')).toThrow('missing notes');
    expect(() => parseBackup('{"notes":[{"bad":true}]}')).toThrow('no valid notes');
  });

  it('coerces missing optional fields and drops invalid cards', () => {
    const parsed = parseBackup(
      JSON.stringify({
        notes: [{ id: 'n1', term: 'ssh' }],
        cards: [{ refId: 'n1', box: 9, dueAt: 0 }, { refId: 'n1', box: 3, dueAt: 1 }],
      }),
    );
    expect(parsed.notes[0]).toMatchObject({ id: 'n1', term: 'ssh', definition: '', tags: [], entries: [] });
    expect(parsed.cards).toEqual([{ refId: 'n1', box: 3, dueAt: 1 }]);
  });
});

describe('mergeNotes', () => {
  it('keeps local notes, adds new ids, newer copy wins on collision', () => {
    const local = [note('n1', 'nmap', 10), note('n2', 'chmod', 10)];
    const incoming = [note('n1', 'nmap edited', 20), note('n2', 'chmod stale', 5), note('n3', 'ssh', 1)];
    const merged = mergeNotes(local, incoming);
    expect(merged.map((n) => [n.id, n.term])).toEqual([
      ['n1', 'nmap edited'], // incoming newer
      ['n2', 'chmod'], // local newer
      ['n3', 'ssh'], // new id appended
    ]);
  });
});

describe('mergeCards', () => {
  it('keeps existing progress, adds missing refIds', () => {
    const local: CardState[] = [{ refId: 'n1', box: 3, dueAt: 50 }];
    const incoming: CardState[] = [{ refId: 'n1', box: 1, dueAt: 0 }, { refId: 'n2', box: 2, dueAt: 9 }];
    expect(mergeCards(local, incoming)).toEqual([
      { refId: 'n1', box: 3, dueAt: 50 },
      { refId: 'n2', box: 2, dueAt: 9 },
    ]);
  });
});
