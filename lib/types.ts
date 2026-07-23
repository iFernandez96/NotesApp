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

/**
 * Where AI calls go. 'apikey' hits the OpenAI API with the user's key (billed
 * per token). 'codex' routes through the local Codex CLI over a native-messaging
 * host, so calls ride the user's ChatGPT subscription instead.
 */
export type AuthMode = 'apikey' | 'codex';

/** On-page Codex chat widget prefs. */
export interface ChatSettings {
  /** Master switch for the bottom-right chat bubble. */
  enabled: boolean;
  /** Hostnames where the bubble is suppressed ("hide on this site"). */
  hiddenHosts: string[];
}

export interface Settings {
  authMode: AuthMode;
  openaiKey: string;
  /** Shared by both modes: OpenAI model id, or `codex -m` value (blank = codex default). */
  model: string;
  /**
   * Absolute path to the `codex` binary. Blank (default) means the native
   * host auto-detects it (tries PATH, then falls back to resolving it
   * through your login shell, since GUI-launched browsers often don't
   * inherit PATH additions from .bashrc/.zshrc). Only needed as a manual
   * escape hatch if auto-detect ever fails on a given machine.
   */
  codexPath: string;
  chat: ChatSettings;
}

export const DEFAULT_SETTINGS: Settings = {
  authMode: 'apikey',
  openaiKey: '',
  model: 'gpt-5.4-mini',
  codexPath: '',
  chat: { enabled: true, hiddenHosts: [] },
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
