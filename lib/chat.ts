/**
 * Data model and pure helpers for the on-page Codex chat widget.
 * No DOM, no storage, no browser APIs here — all of that lives in the content
 * script and lib/storage.ts, so this stays unit-testable.
 */

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  ts: number;
}

export interface ChatSession {
  id: string;
  title: string;
  /** Optional per-chat Codex model (`/model`); blank falls back to Settings.model. */
  model?: string;
  messages: ChatMessage[];
  /** Codex thread id, when the bridge reports one — reserved for resume. */
  threadId?: string;
  createdAt: number;
  updatedAt: number;
}

/** Persisted widget chrome state (which chat is open, where it sits). */
export interface ChatUi {
  activeId: string | null;
  minimized: boolean;
  /** Top-left in px; null means the default bottom-right anchor. */
  pos: { x: number; y: number } | null;
}

export const DEFAULT_CHAT_UI: ChatUi = { activeId: null, minimized: true, pos: null };

/** Fresh, empty session. Caller supplies now + id (matches createNote's shape). */
export function newSession(now: number, id: string): ChatSession {
  return { id, title: 'New chat', messages: [], createdAt: now, updatedAt: now };
}

export function makeMessage(
  role: ChatMessage['role'],
  content: string,
  now: number,
  id: string,
): ChatMessage {
  return { id, role, content, ts: now };
}

/** First user line becomes the session title (until renamed). */
export function deriveTitle(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}

/** Append a message; auto-title from the first user message. */
export function appendMessage(session: ChatSession, message: ChatMessage): ChatSession {
  const autoTitle =
    session.messages.length === 0 && message.role === 'user'
      ? deriveTitle(message.content)
      : session.title;
  return {
    ...session,
    title: autoTitle,
    messages: [...session.messages, message],
    updatedAt: message.ts,
  };
}

export function renameSession(session: ChatSession, title: string, now: number): ChatSession {
  const clean = title.replace(/\s+/g, ' ').trim();
  return clean ? { ...session, title: clean, updatedAt: now } : session;
}

/** Insert or replace a session, keeping the list newest-first. */
export function upsertSession(sessions: ChatSession[], session: ChatSession): ChatSession[] {
  const without = sessions.filter((s) => s.id !== session.id);
  return [session, ...without].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteSession(sessions: ChatSession[], id: string): ChatSession[] {
  return sessions.filter((s) => s.id !== id);
}

export interface SlashCommand {
  cmd: string;
  arg: string;
}

/**
 * Parse a leading slash command. `/model gpt-5` -> { cmd:'model', arg:'gpt-5' }.
 * Returns null for anything that isn't a slash command (normal chat text).
 */
export function parseSlash(input: string): SlashCommand | null {
  const m = input.trim().match(/^\/([a-zA-Z]+)\b\s*([\s\S]*)$/);
  if (!m) return null;
  return { cmd: m[1].toLowerCase(), arg: m[2].trim() };
}

/** Supported slash commands, reused for `/help` and unknown-command hints. */
export const SLASH_HELP: ReadonlyArray<{ cmd: string; usage: string; help: string }> = [
  { cmd: 'new', usage: '/new', help: 'Start a new chat' },
  { cmd: 'clear', usage: '/clear', help: 'Clear this chat' },
  { cmd: 'model', usage: '/model [name]', help: 'Show or set the Codex model' },
  { cmd: 'rename', usage: '/rename <title>', help: 'Rename this chat' },
  { cmd: 'delete', usage: '/delete', help: 'Delete this chat' },
  { cmd: 'status', usage: '/status', help: 'Show context + 5h/weekly usage' },
  { cmd: 'compact', usage: '/compact', help: 'Summarize the chat to reclaim context' },
  { cmd: 'help', usage: '/help', help: 'List commands' },
];

export const KNOWN_SLASH: ReadonlySet<string> = new Set(SLASH_HELP.map((c) => c.cmd));

/** One turn sent to Codex. Kept minimal so it's cheap to ship over messaging. */
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** Page the user is chatting from, attached as context. */
export interface ChatContext {
  url: string;
  title: string;
  selection?: string;
}

export function toTurns(messages: ChatMessage[]): ChatTurn[] {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

const CHAT_SYSTEM =
  'You are a helpful, concise assistant embedded in a browser side panel for a ' +
  'Linux and cybersecurity student. Answer directly and practically. Put shell ' +
  'commands in fenced code blocks. Keep answers tight unless asked to expand.';

/**
 * Compose a single Codex prompt from the conversation so far plus optional page
 * context. Continuity is by transcript replay (the whole thread each turn),
 * which works on any Codex version regardless of session-resume support.
 */
export function buildChatPrompt(turns: ChatTurn[], context?: ChatContext): string {
  const parts: string[] = [CHAT_SYSTEM];
  if (context) {
    const ctx = [`The user is on a web page titled "${context.title}" (${context.url}).`];
    if (context.selection?.trim()) {
      ctx.push(`They highlighted this text on the page:\n"""\n${context.selection.trim()}\n"""`);
    }
    parts.push(ctx.join('\n'));
  }
  const transcript = turns
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`)
    .join('\n\n');
  parts.push(
    `Continue the conversation. Reply as the assistant to the latest user message.\n\n${transcript}\n\nAssistant:`,
  );
  return parts.join('\n\n');
}
