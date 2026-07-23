/**
 * Persistence layer over browser.storage.local via wxt's storage wrapper.
 * All logic lives in lib/notes.ts and lib/study.ts; this file only loads,
 * saves, and watches.
 */
import { storage } from 'wxt/utils/storage';
import type { ChatSession, ChatUi } from './chat';
import { DEFAULT_CHAT_UI } from './chat';
import type { StudyLog } from './study';
import type { CardState, Note, Settings } from './types';
import { DEFAULT_SETTINGS, SCHEMA_VERSION } from './types';

const notesItem = storage.defineItem<Note[]>('local:notes', { fallback: [] });
const cardsItem = storage.defineItem<CardState[]>('local:cards', { fallback: [] });
const settingsItem = storage.defineItem<Settings>('local:settings', {
  fallback: DEFAULT_SETTINGS,
});
const schemaItem = storage.defineItem<number>('local:schemaVersion', {
  fallback: SCHEMA_VERSION,
});

export async function loadNotes(): Promise<Note[]> {
  return notesItem.getValue();
}

export async function saveNotes(notes: Note[]): Promise<void> {
  await schemaItem.setValue(SCHEMA_VERSION);
  await notesItem.setValue(notes);
}

/** Insert or replace one note. Returns the updated collection. */
export async function upsertNote(note: Note): Promise<Note[]> {
  const notes = await loadNotes();
  const next = notes.some((n) => n.id === note.id)
    ? notes.map((n) => (n.id === note.id ? note : n))
    : [...notes, note];
  await saveNotes(next);
  return next;
}

export async function deleteNote(id: string): Promise<Note[]> {
  const next = (await loadNotes()).filter((n) => n.id !== id);
  await saveNotes(next);
  return next;
}

export function watchNotes(cb: (notes: Note[]) => void): () => void {
  return notesItem.watch((notes) => cb(notes ?? []));
}

export async function loadCards(): Promise<CardState[]> {
  return cardsItem.getValue();
}

export function watchCards(cb: (cards: CardState[]) => void): () => void {
  return cardsItem.watch((cards) => cb(cards ?? []));
}

/**
 * Fill in fields absent from older stored settings (the item fallback only
 * applies when the whole record is missing, not per-field). Keeps `chat`
 * defined so the widget can read `settings.chat.enabled` safely.
 */
function normalizeSettings(s: Settings | null): Settings {
  if (!s) return DEFAULT_SETTINGS;
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    chat: { ...DEFAULT_SETTINGS.chat, ...(s.chat ?? {}) },
  };
}

export function watchSettings(cb: (settings: Settings) => void): () => void {
  return settingsItem.watch((settings) => cb(normalizeSettings(settings)));
}

export async function saveCards(cards: CardState[]): Promise<void> {
  await cardsItem.setValue(cards);
}

export async function loadSettings(): Promise<Settings> {
  return normalizeSettings(await settingsItem.getValue());
}

export async function saveSettings(settings: Settings): Promise<void> {
  await settingsItem.setValue(settings);
}

/** Reviews per day, feeding the study heatmap. Written only by the background. */
const studyLogItem = storage.defineItem<StudyLog>('local:studyLog', { fallback: {} });

export async function loadStudyLog(): Promise<StudyLog> {
  return studyLogItem.getValue();
}

export async function saveStudyLog(log: StudyLog): Promise<void> {
  await studyLogItem.setValue(log);
}

export function watchStudyLog(cb: (log: StudyLog) => void): () => void {
  return studyLogItem.watch((log) => cb(log ?? {}));
}

/**
 * Codex chat widget state. Written directly by the content script (independent
 * of the notes write-queue) and watched so every open tab stays in sync.
 */
const chatsItem = storage.defineItem<ChatSession[]>('local:chats', { fallback: [] });
const chatUiItem = storage.defineItem<ChatUi>('local:chatUi', { fallback: DEFAULT_CHAT_UI });

export async function loadChats(): Promise<ChatSession[]> {
  return chatsItem.getValue();
}

export async function saveChats(chats: ChatSession[]): Promise<void> {
  await chatsItem.setValue(chats);
}

export function watchChats(cb: (chats: ChatSession[]) => void): () => void {
  return chatsItem.watch((chats) => cb(chats ?? []));
}

export async function loadChatUi(): Promise<ChatUi> {
  return { ...DEFAULT_CHAT_UI, ...(await chatUiItem.getValue()) };
}

export async function saveChatUi(ui: ChatUi): Promise<void> {
  await chatUiItem.setValue(ui);
}

export function watchChatUi(cb: (ui: ChatUi) => void): () => void {
  return chatUiItem.watch((ui) => cb({ ...DEFAULT_CHAT_UI, ...(ui ?? {}) }));
}

/**
 * When the user last exported a backup. Written directly from the settings
 * view: an isolated scalar with no read-modify-write, so it can skip the
 * background write queue.
 */
const lastExportItem = storage.defineItem<number>('local:lastExportAt', { fallback: 0 });

export async function loadLastExport(): Promise<number> {
  return lastExportItem.getValue();
}

export async function saveLastExport(ts: number): Promise<void> {
  await lastExportItem.setValue(ts);
}
