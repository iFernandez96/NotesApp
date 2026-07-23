/**
 * Message protocol between surfaces (overlay, popup, sidebar, tab) and the
 * background worker. The background is the single writer to storage and the
 * only place that calls OpenAI.
 */
import type { ChatContext, ChatTurn, OutgoingFile, OutgoingImage } from './chat';
import type { CodexReply } from './codex';
import type { ReviewUndo, StudyLog } from './study';
import type { TldrPage } from './tldr';
import type { CardState, NewEntryInput, NewNoteInput, Note, Settings } from './types';

export interface AiDraft {
  term: string;
  definition: string;
  example: string;
  tags: string[];
}

export type AppMessage =
  | { type: 'getAll' }
  | { type: 'createNote'; input: NewNoteInput }
  | { type: 'appendEntry'; noteId: string; input: NewEntryInput }
  | { type: 'updateNote'; note: Note }
  | { type: 'patchNote'; id: string; patch: Partial<Pick<Note, 'pinned' | 'entrySort'>> }
  | { type: 'deleteNote'; id: string }
  | { type: 'deleteEntry'; noteId: string; entryId: string }
  | { type: 'reviewCard'; refId: string; gotIt: boolean }
  | { type: 'undoReview'; undo: ReviewUndo }
  | { type: 'suspendCard'; refId: string }
  | { type: 'unsuspendAll' }
  | { type: 'renameTag'; from: string; to: string }
  | { type: 'saveSettings'; settings: Settings }
  | { type: 'aiExplain'; text: string; pageTitle: string }
  | { type: 'aiAutofill'; term: string }
  | { type: 'aiAsk'; question: string }
  | { type: 'aiListModels' }
  | { type: 'codexPing' }
  | { type: 'codexListModels' }
  | {
      type: 'chatSend';
      requestId: string;
      turns: ChatTurn[];
      model?: string;
      effort?: string;
      context?: ChatContext;
      /** Images attached to the latest turn (passed to `codex exec -i`). */
      images?: OutgoingImage[];
      /** Text files attached to the latest turn (inlined into the prompt). */
      files?: OutgoingFile[];
    }
  | { type: 'chatCancel'; requestId: string }
  | { type: 'tldrFetch'; term: string }
  | { type: 'importData'; notes: Note[]; cards: CardState[] };

export type { TldrPage };

export interface AllData {
  notes: Note[];
  cards: CardState[];
  settings: Settings;
  studyLog: StudyLog;
}

/** Overlay control messages sent background -> content script. */
export type OverlayMessage =
  | { type: 'toggleOverlay'; selection: string }
  | { type: 'openChat'; selection?: string };

export interface Ok<T> {
  ok: true;
  data: T;
}
export interface Err {
  ok: false;
  error: string;
}
export type Result<T> = Ok<T> | Err;

export async function sendMessage<T>(message: AppMessage): Promise<T> {
  const result = (await browser.runtime.sendMessage(message)) as Result<T> | undefined;
  if (!result) throw new Error('No response from background');
  if (!result.ok) throw new Error(result.error);
  return result.data;
}
