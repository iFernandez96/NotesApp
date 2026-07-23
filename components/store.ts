/**
 * UI-side store: in-memory cache of notes/cards/settings, kept live via
 * storage watch. Writes go through the background worker; the local cache is
 * updated optimistically from the response.
 */
import type { CodexModelInfo } from '@/lib/codex';
import { sendMessage } from '@/lib/messages';
import type { AiDraft, AllData, TldrPage } from '@/lib/messages';
import { watchCards, watchNotes, watchSettings, watchStudyLog } from '@/lib/storage';
import type { ReviewUndo, StudyLog } from '@/lib/study';
import type { CardState, NewEntryInput, NewNoteInput, Note, Settings, Source } from '@/lib/types';
import { DEFAULT_SETTINGS } from '@/lib/types';

export type Surface = 'popup' | 'sidepanel' | 'tab';

export type Route =
  | { view: 'list' }
  | { view: 'note'; id: string }
  | { view: 'new'; term?: string; definition?: string; source?: Source }
  | { view: 'study' }
  | { view: 'cards'; tag: string | null }
  | { view: 'ask' }
  | { view: 'settings' }
  | { view: 'welcome' };

export interface State {
  notes: Note[];
  cards: CardState[];
  settings: Settings;
  studyLog: StudyLog;
  route: Route;
  query: string;
  tag: string | null;
}

type Listener = () => void;

export class Store {
  state: State = {
    notes: [],
    cards: [],
    settings: DEFAULT_SETTINGS,
    studyLog: {},
    route: { view: 'list' },
    query: '',
    tag: null,
  };
  readonly surface: Surface;
  private listeners = new Set<Listener>();
  // Signature of the last-applied notes, so the storage.watch echo of our own
  // write is recognized and skipped (dedupe self-writes).
  private notesSig = '';

  /** Apply a fresh notes array. Returns whether it actually changed. */
  private setNotes(notes: Note[]): boolean {
    const sig = JSON.stringify(notes);
    const changed = sig !== this.notesSig;
    this.notesSig = sig;
    this.state.notes = notes;
    return changed;
  }

  constructor(surface: Surface) {
    this.surface = surface;
  }

  async init(): Promise<void> {
    const data = await sendMessage<AllData>({ type: 'getAll' });
    Object.assign(this.state, data);
    this.notesSig = JSON.stringify(this.state.notes);
    // Live-sync when ANOTHER surface writes. Our own writes already updated
    // state and emitted, and storage.watch echoes them back with identical
    // data; skip those so a single write causes a single render (no refocus
    // race, no doubled entrance animation).
    watchNotes((notes) => {
      const sig = JSON.stringify(notes);
      if (sig === this.notesSig) return;
      this.notesSig = sig;
      this.state.notes = notes;
      this.emit();
    });
    // Silent updates: views read these fresh on next render. Emitting here
    // would tear down an active flashcard session or a half-edited settings form.
    watchCards((cards) => {
      this.state.cards = cards;
    });
    watchSettings((settings) => {
      this.state.settings = settings;
    });
    watchStudyLog((log) => {
      this.state.studyLog = log;
    });
  }

  subscribe(fn: Listener): void {
    this.listeners.add(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  go(route: Route): void {
    this.state.route = route;
    this.emit();
  }

  setQuery(query: string): void {
    this.state.query = query;
    this.emit();
  }

  setTag(tag: string | null): void {
    this.state.tag = tag;
    this.emit();
  }

  note(id: string): Note | undefined {
    return this.state.notes.find((n) => n.id === id);
  }

  async createNote(input: NewNoteInput): Promise<void> {
    // Guard the emit: if the storage-watch echo already applied + rendered this,
    // setNotes returns false and we don't double-render.
    if (this.setNotes(await sendMessage<Note[]>({ type: 'createNote', input }))) this.emit();
  }

  async appendEntry(noteId: string, input: NewEntryInput): Promise<void> {
    if (this.setNotes(await sendMessage<Note[]>({ type: 'appendEntry', noteId, input }))) this.emit();
  }

  async updateNote(note: Note): Promise<void> {
    // Await-then-emit (no optimistic paint): a mid-edit form keeps its hold
    // during the write, so a failed save doesn't destroy the form before its
    // catch can react. Local writes are near-instant, so the wait is invisible.
    const stamped = { ...note, updatedAt: Date.now() };
    if (this.setNotes(await sendMessage<Note[]>({ type: 'updateNote', note: stamped }))) this.emit();
  }

  /**
   * Change one scalar field (pin, entry sort) without sending a whole-note
   * snapshot, so a rapid pin+sort or a cross-surface toggle can't clobber each
   * other. Read-modify-write happens against the current note in the background.
   */
  async patchNote(id: string, patch: Partial<Pick<Note, 'pinned' | 'entrySort'>>): Promise<void> {
    if (this.setNotes(await sendMessage<Note[]>({ type: 'patchNote', id, patch }))) this.emit();
  }

  async deleteNote(id: string): Promise<void> {
    const prev = this.state.notes;
    this.setNotes(prev.filter((n) => n.id !== id));
    this.emit();
    try {
      if (this.setNotes(await sendMessage<Note[]>({ type: 'deleteNote', id }))) this.emit();
    } catch (err) {
      this.setNotes(prev); // roll the optimistic removal back on failure
      this.emit();
      throw err;
    }
  }

  async deleteEntry(noteId: string, entryId: string): Promise<void> {
    if (this.setNotes(await sendMessage<Note[]>({ type: 'deleteEntry', noteId, entryId }))) this.emit();
  }

  async reviewCard(refId: string, gotIt: boolean): Promise<void> {
    this.state.cards = await sendMessage<CardState[]>({ type: 'reviewCard', refId, gotIt });
    // No emit: the flashcard view advances itself; avoids re-rendering mid-flip
  }

  async undoReview(undo: ReviewUndo): Promise<void> {
    this.state.cards = await sendMessage<CardState[]>({ type: 'undoReview', undo });
    // No emit, same reason as reviewCard
  }

  async suspendCard(refId: string): Promise<void> {
    this.state.cards = await sendMessage<CardState[]>({ type: 'suspendCard', refId });
  }

  async unsuspendAll(): Promise<void> {
    this.state.cards = await sendMessage<CardState[]>({ type: 'unsuspendAll' });
    this.emit();
  }

  async renameTag(from: string, to: string): Promise<void> {
    if (this.setNotes(await sendMessage<Note[]>({ type: 'renameTag', from, to }))) this.emit();
  }

  tldrFetch(term: string): Promise<TldrPage> {
    return sendMessage<TldrPage>({ type: 'tldrFetch', term });
  }

  async togglePin(id: string): Promise<void> {
    const note = this.note(id);
    if (!note) return;
    await this.patchNote(id, { pinned: !note.pinned || undefined });
  }

  async saveSettings(settings: Settings): Promise<void> {
    // Await-then-set: a failed write must not leave the unsaved value in state
    // (it would otherwise be used for AI calls and shown as current on reload).
    await sendMessage({ type: 'saveSettings', settings });
    this.state.settings = settings;
    this.emit();
  }

  aiAutofill(term: string): Promise<AiDraft> {
    return sendMessage<AiDraft>({ type: 'aiAutofill', term });
  }

  aiAsk(question: string): Promise<string> {
    return sendMessage<string>({ type: 'aiAsk', question });
  }

  aiListModels(): Promise<string[]> {
    return sendMessage<string[]>({ type: 'aiListModels' });
  }

  codexPing(): Promise<string> {
    return sendMessage<string>({ type: 'codexPing' });
  }

  codexListModels(): Promise<CodexModelInfo[]> {
    return sendMessage<CodexModelInfo[]>({ type: 'codexListModels' });
  }

  async importData(notes: Note[], cards: CardState[]): Promise<void> {
    const data = await sendMessage<{ notes: Note[]; cards: CardState[] }>({
      type: 'importData',
      notes,
      cards,
    });
    this.setNotes(data.notes);
    this.state.cards = data.cards;
    this.emit();
  }
}
