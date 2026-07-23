import { describe, expect, it } from 'vitest';
import {
  allTags,
  appendEntry,
  createEntry,
  createNote,
  filterByTag,
  findAppendTarget,
  normalizeTags,
  noteToMarkdown,
  renameTag,
  searchNotes,
  sortByUpdated,
  sortEntries,
  updateEntry,
} from './notes';
import type { Note } from './types';

let counter = 0;
const id = () => `id-${++counter}`;

function note(term: string, extra: Partial<Note> = {}): Note {
  return {
    ...createNote({ term, definition: `${term} def`, tags: [] }, 1000, id()),
    ...extra,
  };
}

describe('createNote', () => {
  it('trims fields and drops empty example', () => {
    const n = createNote(
      { term: '  nmap ', definition: ' scanner ', example: '  ', tags: ['Net', '#net', ' '] },
      42,
      'n1',
    );
    expect(n.term).toBe('nmap');
    expect(n.definition).toBe('scanner');
    expect(n.example).toBeUndefined();
    expect(n.tags).toEqual(['net']);
    expect(n.createdAt).toBe(42);
    expect(n.updatedAt).toBe(42);
  });
});

describe('appendEntry', () => {
  it('adds entry and bumps updatedAt without mutating original', () => {
    const n = note('ssh');
    const e = createEntry({ title: '-L', body: 'port forward' }, 2000, 'e1');
    const next = appendEntry(n, e, 2000);
    expect(next.entries).toHaveLength(1);
    expect(next.updatedAt).toBe(2000);
    expect(n.entries).toHaveLength(0);
  });
});

describe('normalizeTags', () => {
  it('lowercases, dedupes, strips # and empties', () => {
    expect(normalizeTags(['Networking', 'networking', '#Bash', '', '  '])).toEqual([
      'networking',
      'bash',
    ]);
  });
});

describe('findAppendTarget', () => {
  const notes = [note('nmap'), note('ssh -L')];

  it('matches exact term case-insensitively', () => {
    expect(findAppendTarget(notes, 'NMAP')?.term).toBe('nmap');
  });

  it('matches when typed term starts with an existing single-word term', () => {
    expect(findAppendTarget(notes, 'nmap -sS')?.term).toBe('nmap');
  });

  it('returns undefined for no match or empty input', () => {
    expect(findAppendTarget(notes, 'tcpdump')).toBeUndefined();
    expect(findAppendTarget(notes, '   ')).toBeUndefined();
  });
});

describe('searchNotes', () => {
  const nmap = note('nmap', {
    entries: [createEntry({ title: '-sS', body: 'stealth SYN scan' }, 1, 'e1')],
    updatedAt: 300,
  });
  const ssh = note('ssh', { tags: ['networking'], updatedAt: 500 });
  const chmod = note('chmod', { updatedAt: 100 });
  const notes = [nmap, ssh, chmod];

  it('empty query returns all sorted by updatedAt desc', () => {
    expect(searchNotes(notes, '').map((n) => n.term)).toEqual(['ssh', 'nmap', 'chmod']);
  });

  it('matches entry bodies', () => {
    expect(searchNotes(notes, 'stealth').map((n) => n.term)).toEqual(['nmap']);
  });

  it('matches tags and requires all words', () => {
    expect(searchNotes(notes, 'networking').map((n) => n.term)).toEqual(['ssh']);
    expect(searchNotes(notes, 'ssh networking').map((n) => n.term)).toEqual(['ssh']);
    expect(searchNotes(notes, 'ssh stealth')).toEqual([]);
  });
});

describe('updateEntry', () => {
  it('edits in place, keeps id and addedAt, bumps note updatedAt', () => {
    const n = appendEntry(note('nmap'), createEntry({ title: '-sS', body: 'syn' }, 5, 'e1'), 5);
    const next = updateEntry(n, 'e1', { title: '-sS', body: 'SYN scan, needs root', example: '$ x' }, 9);
    expect(next.entries[0]).toMatchObject({ id: 'e1', addedAt: 5, body: 'SYN scan, needs root' });
    expect(next.updatedAt).toBe(9);
    expect(n.entries[0].body).toBe('syn'); // no mutation
  });
});

describe('sortEntries', () => {
  it('alpha sorts by title without mutating; added keeps order', () => {
    const entries = [
      createEntry({ title: '-v', body: 'x' }, 1, 'e1'),
      createEntry({ title: '-A', body: 'x' }, 2, 'e2'),
    ];
    expect(sortEntries(entries, 'alpha').map((e) => e.title)).toEqual(['-A', '-v']);
    expect(sortEntries(entries, 'added').map((e) => e.title)).toEqual(['-v', '-A']);
    expect(entries[0].title).toBe('-v');
  });
});

describe('sortByUpdated', () => {
  it('pinned first, then recency', () => {
    const notes = [
      note('old-pinned', { pinned: true, updatedAt: 10 }),
      note('newest', { updatedAt: 900 }),
      note('mid', { updatedAt: 500 }),
    ];
    expect(sortByUpdated(notes).map((n) => n.term)).toEqual(['old-pinned', 'newest', 'mid']);
  });
});

describe('renameTag', () => {
  it('renames across notes, merges duplicates, skips no-ops', () => {
    const notes = [note('a', { tags: ['net', 'bash'] }), note('b', { tags: ['net', 'network'] })];
    const renamed = renameTag(notes, 'net', 'network');
    expect(renamed[0].tags).toEqual(['network', 'bash']);
    expect(renamed[1].tags).toEqual(['network']); // merged, deduped
    expect(renamed[0].updatedAt).toBe(notes[0].updatedAt); // housekeeping, no bump
    expect(renameTag(notes, '', 'x')).toBe(notes);
  });
});

describe('noteToMarkdown', () => {
  it('renders term, definition, synopsis, entries, tags, source', () => {
    let n = note('nmap', { tags: ['networking'], example: 'nmap -sS host', source: { url: 'https://x.y/a', title: 'Article' } });
    n = appendEntry(n, createEntry({ title: '-sS', body: 'SYN scan', example: 'nmap -sS 10.0.0.1' }, 2, 'e1'), 2);
    const md = noteToMarkdown(n);
    expect(md).toContain('# nmap');
    expect(md).toContain('```sh\nnmap -sS host\n```');
    expect(md).toContain('- **-sS** SYN scan');
    expect(md).toContain('Tags: `networking`');
    expect(md).toContain('Source: https://x.y/a');
  });
});

describe('tags', () => {
  const notes = [
    note('a', { tags: ['net', 'bash'] }),
    note('b', { tags: ['net'] }),
    note('c', { tags: ['perms'] }),
  ];

  it('allTags sorts by frequency then name', () => {
    expect(allTags(notes)).toEqual(['net', 'bash', 'perms']);
  });

  it('filterByTag filters and null passes through', () => {
    expect(filterByTag(notes, 'net')).toHaveLength(2);
    expect(filterByTag(notes, null)).toHaveLength(3);
  });
});
