/** Where a capture came from. Attached invisibly at capture time. */
export interface Source {
  url: string;
  title: string;
}

export interface Entry {
  id: string;
  title: string;
  body: string;
  example?: string;
  source?: Source;
  addedAt: number;
}

export interface Note {
  id: string;
  term: string;
  definition: string;
  example?: string;
  tags: string[];
  entries: Entry[];
  source?: Source;
  pinned?: boolean;
  /** Render order for entries: capture order (default) or alphabetical. */
  entrySort?: 'added' | 'alpha';
  createdAt: number;
  updatedAt: number;
}

/** Leitner-lite flashcard state. One card per note and per entry. */
export interface CardState {
  refId: string;
  box: 1 | 2 | 3;
  dueAt: number;
  /** Excluded from sessions until unsuspended. */
  suspended?: boolean;
  /** Times this card was missed. High counts mark trouble cards. */
  lapses?: number;
}

export interface Settings {
  openaiKey: string;
  model: string;
}

export const DEFAULT_SETTINGS: Settings = {
  openaiKey: '',
  model: 'gpt-5.4-mini',
};

export const SCHEMA_VERSION = 1;

export interface NewNoteInput {
  term: string;
  definition: string;
  example?: string;
  tags: string[];
  source?: Source;
  /** Seed entries created with the note (tldr import). */
  entries?: NewEntryInput[];
}

export interface NewEntryInput {
  title: string;
  body: string;
  example?: string;
  source?: Source;
}
