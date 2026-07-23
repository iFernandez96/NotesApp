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
  /** A locally-rendered failure note (not a real Codex reply) — lets the UI style it distinctly and offer Retry. */
  error?: boolean;
  /** Files/images the user attached to this message. Metadata only — bytes are
   * sent to Codex at send time, never persisted in chat history. */
  attachments?: Attachment[];
}

/** Display metadata for an attachment kept in chat history (no bytes). */
export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  kind: 'image' | 'text' | 'other';
  size: number;
  /** Where it came from: a picked file, or an image scraped off the page. */
  source: 'upload' | 'page';
}

/** Classify an attachment from its MIME type / filename. */
export function attachmentKind(mimeType: string, name = ''): Attachment['kind'] {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('text/')) return 'text';
  if (/^(application\/(json|xml|javascript|x-sh|x-yaml|yaml|toml)|application\/.*\+xml)$/.test(mimeType))
    return 'text';
  if (/\.(txt|md|markdown|json|ya?ml|toml|csv|tsv|log|ini|conf|cfg|xml|html?|css|js|jsx|ts|tsx|py|rb|go|rs|c|h|cpp|hpp|java|kt|sh|bash|zsh|sql|env)$/i.test(name))
    return 'text';
  return 'other';
}

export interface ChatSession {
  id: string;
  title: string;
  /** Optional per-chat Codex model (`/model`); blank falls back to Settings.model. */
  model?: string;
  /** Optional per-chat reasoning effort (`/effort`); blank falls back to the user's own ~/.codex/config.toml default. */
  effort?: string;
  messages: ChatMessage[];
  /** Codex thread id, when the bridge reports one — reserved for resume. */
  threadId?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * Which screen corner each axis is anchored to, and the offset (px) from it —
 * keeps a manually-dragged spot in the same visual quadrant across window
 * resizes and zoom changes, instead of drifting from a frozen absolute {x,y}.
 */
export interface ChatPos {
  anchorX: 'left' | 'right';
  anchorY: 'top' | 'bottom';
  offsetX: number;
  offsetY: number;
}

/** Persisted widget chrome state (which chat is open, where it sits). */
export interface ChatUi {
  activeId: string | null;
  minimized: boolean;
  /** null means the default bottom-right anchor. */
  pos: ChatPos | null;
  /** null means the default panel size. Re-clamped against the live viewport on every read. */
  size: { width: number; height: number } | null;
}

export const DEFAULT_CHAT_UI: ChatUi = { activeId: null, minimized: true, pos: null, size: null };

// Below this, the header's icon buttons + input row start wrapping/clipping
// (checked against .head's padding/gaps and .inputrow's fixed send button
// in chat.content/style.css) — still comfortably usable, just compact.
export const PANEL_MIN_SIZE = { width: 240, height: 280 };

/** Clamp a persisted/dragged size to sane bounds and the live viewport. */
export function clampPanelSize(
  size: { width: number; height: number },
  viewportW: number,
  viewportH: number,
  margin: number,
): { width: number; height: number } {
  const maxW = Math.max(PANEL_MIN_SIZE.width, viewportW - margin * 2);
  const maxH = Math.max(PANEL_MIN_SIZE.height, viewportH - margin * 2);
  return {
    width: Math.min(maxW, Math.max(PANEL_MIN_SIZE.width, size.width)),
    height: Math.min(maxH, Math.max(PANEL_MIN_SIZE.height, size.height)),
  };
}

/** Absolute top-left -> corner-relative anchor. */
export function toAnchoredPos(
  x: number,
  y: number,
  w: number,
  h: number,
  viewportW: number,
  viewportH: number,
): ChatPos {
  const anchorX = x + w / 2 < viewportW / 2 ? 'left' : 'right';
  const anchorY = y + h / 2 < viewportH / 2 ? 'top' : 'bottom';
  return {
    anchorX,
    anchorY,
    offsetX: anchorX === 'left' ? x : viewportW - (x + w),
    offsetY: anchorY === 'top' ? y : viewportH - (y + h),
  };
}

/** Reverse of toAnchoredPos: reconstruct absolute top-left at the CURRENT viewport size. */
export function fromAnchoredPos(
  pos: ChatPos,
  w: number,
  h: number,
  viewportW: number,
  viewportH: number,
): { x: number; y: number } {
  return {
    x: pos.anchorX === 'left' ? pos.offsetX : viewportW - w - pos.offsetX,
    y: pos.anchorY === 'top' ? pos.offsetY : viewportH - h - pos.offsetY,
  };
}

/** True for the old absolute {x,y} shape, so a previously-saved position can migrate instead of resetting. */
export function isLegacyPos(pos: unknown): pos is { x: number; y: number } {
  return (
    !!pos &&
    typeof (pos as Record<string, unknown>).x === 'number' &&
    typeof (pos as Record<string, unknown>).y === 'number'
  );
}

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
  { cmd: 'effort', usage: '/effort [level]', help: 'Show or set the reasoning effort (e.g. low/medium/high)' },
  { cmd: 'rename', usage: '/rename <title>', help: 'Rename this chat' },
  { cmd: 'delete', usage: '/delete', help: 'Delete this chat' },
  { cmd: 'status', usage: '/status', help: 'Show context + 5h/weekly usage' },
  { cmd: 'compact', usage: '/compact', help: 'Summarize the chat to reclaim context' },
  { cmd: 'images', usage: '/images', help: 'Attach all images on the page' },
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

/**
 * An image sent with a chat turn. Either inline bytes (`dataBase64`, for
 * uploaded/inline images) or a `url` the bridge downloads (for cross-origin page
 * images — keeps the native-messaging payload small). One of the two is set.
 */
export interface OutgoingImage {
  name: string;
  mimeType: string;
  dataBase64?: string;
  url?: string;
}

/** A text file sent with a chat turn; its contents get inlined into the prompt. */
export interface OutgoingFile {
  name: string;
  content: string;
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
export function buildChatPrompt(
  turns: ChatTurn[],
  context?: ChatContext,
  files?: OutgoingFile[],
  imageCount = 0,
): string {
  const parts: string[] = [CHAT_SYSTEM];
  if (context) {
    const ctx = [`The user is on a web page titled "${context.title}" (${context.url}).`];
    if (context.selection?.trim()) {
      ctx.push(`They highlighted this text on the page:\n"""\n${context.selection.trim()}\n"""`);
    }
    parts.push(ctx.join('\n'));
  }
  if (files?.length) {
    parts.push(
      files
        .map((f) => `The user attached a file "${f.name}". Its contents:\n"""\n${f.content}\n"""`)
        .join('\n\n'),
    );
  }
  if (imageCount > 0) {
    parts.push(
      `The user attached ${imageCount} image${imageCount === 1 ? '' : 's'}, provided to you directly. Describe or use ${imageCount === 1 ? 'it' : 'them'} as relevant to their message.`,
    );
  }
  const transcript = turns
    .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`)
    .join('\n\n');
  parts.push(
    `Continue the conversation. Reply as the assistant to the latest user message.\n\n${transcript}\n\nAssistant:`,
  );
  return parts.join('\n\n');
}
