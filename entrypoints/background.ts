import { askQuestion, autofillTerm, explainSelection, listModels } from '@/lib/ai';
import { buildChatPrompt } from '@/lib/chat';
import { chatCodex, listCodexModels, pingCodex } from '@/lib/codex';
import { mergeCards, mergeNotes } from '@/lib/backup';
import { createLogger } from '@/lib/log';
import type { AllData, AppMessage, OverlayMessage, Result } from '@/lib/messages';
import { appendEntry, createEntry, createNote, renameTag } from '@/lib/notes';
import { parseTldr } from '@/lib/tldr';
import type { Note } from '@/lib/types';
import {
  deleteNote,
  loadCards,
  loadNotes,
  loadSettings,
  loadStudyLog,
  saveCards,
  saveNotes,
  saveSettings,
  saveStudyLog,
  upsertNote,
} from '@/lib/storage';
import {
  applyUndo,
  buildDeck,
  bumpLog,
  dueCount,
  pruneStates,
  review,
  toggleSuspend,
  unsuspendAll,
} from '@/lib/study';

const log = createLogger('background');

export default defineBackground(() => {
  // Catches anything that escapes a handler's own try/catch — the last line
  // of defense for silent failures (e.g. the extension "installs but nothing
  // works", with the real cause otherwise invisible outside devtools).
  self.addEventListener('error', (e) => {
    void log.error('uncaught error', e.message, `${e.filename}:${e.lineno}`);
  });
  self.addEventListener('unhandledrejection', (e) => {
    void log.error('unhandled rejection', e.reason);
  });

  void log.info('background started', navigator.userAgent);

  browser.runtime.onInstalled.addListener(async (details) => {
    void log.info('onInstalled', details.reason);
    // onInstalled fires on every reload, not just a fresh install — without
    // clearing first, re-creating the same ids throws "duplicate id" and the
    // items can end up missing from the right-click menu.
    await browser.contextMenus.removeAll();
    browser.contextMenus.create({
      id: 'linux-notes-capture',
      title: 'Add to Linux Notes',
      contexts: ['selection'],
    });
    browser.contextMenus.create({
      id: 'linux-notes-chat',
      title: 'Ask Codex about "%s"', // %s is the highlighted text
      contexts: ['selection'],
    });
    void updateBadge();
    // One-time hello on a fresh install (not on updates/reloads)
    if (details.reason === 'install') {
      void browser.tabs.create({ url: browser.runtime.getURL('/app.html#welcome') });
    }
  });

  // Due-card count on the toolbar icon. Refreshed on every write and hourly
  // (cards become due as time passes, even with the worker asleep).
  browser.alarms.create('due-badge', { periodInMinutes: 60 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'due-badge') void updateBadge();
  });
  void updateBadge();

  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'linux-notes-capture' && tab?.id != null) {
      void openOverlay(tab, info.selectionText ?? '');
    } else if (info.menuItemId === 'linux-notes-chat' && tab?.id != null) {
      // Ask the on-page chat widget to open with the selection. Fails
      // silently to the user if the page can't host a content script (e.g.
      // browser-internal pages) — still worth logging, since the same error
      // shows up if the chat content script never registered at all.
      void browser.tabs
        .sendMessage(tab.id, { type: 'openChat', selection: info.selectionText ?? '' })
        .catch((err: unknown) => void log.error('openChat send failed', err));
    }
  });

  browser.commands.onCommand.addListener(async (command) => {
    if (command !== 'capture-note') return;
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id != null) void openOverlay(tab, '');
  });

  browser.runtime.onMessage.addListener((message: AppMessage, _sender, sendResponse) => {
    const startedAt = Date.now();
    void log.debug('message', message.type);
    dispatch(message)
      .then((data) => {
        void log.debug('message ok', message.type, `${Date.now() - startedAt}ms`);
        sendResponse({ ok: true, data } satisfies Result<unknown>);
      })
      .catch((err: unknown) => {
        void log.error('message failed', message.type, err);
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies Result<never>);
      });
    return true; // async response
  });
});

async function openOverlay(tab: { id?: number; url?: string; title?: string }, selection: string) {
  const message: OverlayMessage = { type: 'toggleOverlay', selection };
  try {
    await browser.tabs.sendMessage(tab.id!, message);
  } catch (err) {
    // Content script not present (browser page, PDF, tab open since install).
    // Fall back to the full app, carrying the selection and source along.
    void log.debug('overlay send failed, falling back to app tab', err);
    const params = new URLSearchParams();
    if (selection) params.set('sel', selection);
    if (tab.url && /^https?:/.test(tab.url)) {
      params.set('url', tab.url);
      if (tab.title) params.set('title', tab.title);
    }
    const suffix = params.size > 0 ? `#capture?${params.toString()}` : '';
    await browser.tabs.create({ url: browser.runtime.getURL(`/app.html${suffix}`) });
  }
}

const WRITE_TYPES = new Set<AppMessage['type']>([
  'createNote',
  'appendEntry',
  'updateNote',
  'patchNote',
  'deleteNote',
  'deleteEntry',
  'reviewCard',
  'undoReview',
  'suspendCard',
  'unsuspendAll',
  'renameTag',
  'saveSettings',
  'importData',
]);

/**
 * Storage mutations are read-modify-write, so concurrent messages could
 * clobber each other. Chain all writes on one promise; reads and AI calls
 * stay concurrent.
 */
let writeChain: Promise<unknown> = Promise.resolve();

/** In-flight chat requests, keyed by the id the content script generated, so a `chatCancel` can abort the matching one. */
const abortControllers = new Map<string, AbortController>();

function dispatch(message: AppMessage): Promise<unknown> {
  if (!WRITE_TYPES.has(message.type)) return handle(message);
  const run = writeChain.then(
    () => handle(message),
    () => handle(message),
  );
  writeChain = run.catch(() => {});
  run.then(() => updateBadge()).catch(() => {});
  return run;
}

const TLDR_BASE = 'https://raw.githubusercontent.com/tldr-pages/tldr/main/pages';

/** Fetch and parse a tldr page: common first, then the linux platform dir. */
async function fetchTldr(term: string) {
  const cmd = term.trim().toLowerCase().split(/\s+/)[0].replace(/[^a-z0-9._+-]/g, '');
  if (!cmd) throw new Error('Type a command first');
  for (const platform of ['common', 'linux']) {
    const res = await fetch(`${TLDR_BASE}/${platform}/${cmd}.md`);
    if (res.ok) {
      const page = parseTldr(await res.text());
      if (page.entries.length > 0 || page.definition) return page;
    }
  }
  throw new Error(`No tldr page for "${cmd}"`);
}

/** Show how many flashcards are due on the toolbar icon. Empty when caught up. */
async function updateBadge(): Promise<void> {
  try {
    const [notes, cards] = await Promise.all([loadNotes(), loadCards()]);
    const due = dueCount(buildDeck(notes), cards, Date.now());
    // MV3 Chrome exposes `action`, MV2 Firefox `browserAction`
    const action = browser.action ?? browser.browserAction;
    await action.setBadgeText({ text: due > 0 ? String(due) : '' });
    await action.setBadgeBackgroundColor({ color: '#e8a75d' });
    // Not available everywhere (Chrome 110+, Firefox); default is fine without it
    if (action.setBadgeTextColor) await action.setBadgeTextColor({ color: '#131519' });
  } catch (err) {
    // Badge is decoration; never let it break message handling
    void log.debug('updateBadge failed', err);
  }
}

/** Prune orphaned card states, swallowing any storage error (best-effort). */
async function pruneCardsQuietly(notes: Note[]): Promise<void> {
  try {
    await saveCards(pruneStates(await loadCards(), buildDeck(notes)));
  } catch (err) {
    // Orphaned states are inert and re-pruned on the next delete/import.
    void log.debug('pruneCardsQuietly failed', err);
  }
}

async function handle(message: AppMessage): Promise<unknown> {
  switch (message.type) {
    case 'getAll': {
      const [notes, cards, settings, studyLog] = await Promise.all([
        loadNotes(),
        loadCards(),
        loadSettings(),
        loadStudyLog(),
      ]);
      return { notes, cards, settings, studyLog } satisfies AllData;
    }
    case 'createNote': {
      const now = Date.now();
      let note = createNote(message.input, now, crypto.randomUUID());
      if (!note.term) throw new Error('Term is required');
      // Seed entries (tldr import) land with the note in one write
      for (const input of message.input.entries ?? []) {
        note = appendEntry(note, createEntry(input, now, crypto.randomUUID()), now);
      }
      return upsertNote(note);
    }
    case 'appendEntry': {
      const notes = await loadNotes();
      const target = notes.find((n) => n.id === message.noteId);
      if (!target) throw new Error('Note not found');
      const entry = createEntry(message.input, Date.now(), crypto.randomUUID());
      if (!entry.title) throw new Error('Entry title is required');
      return upsertNote(appendEntry(target, entry, Date.now()));
    }
    case 'updateNote': {
      // Merge against the CURRENT persisted note so a concurrent append from
      // another surface survives, without resurrecting anything: iterate the
      // current entries (source of truth for existence), applying this caller's
      // edited version where the payload still has that id. Payload-only ids
      // (e.g. an entry deleted elsewhere) are dropped, not restored.
      const cur = (await loadNotes()).find((n) => n.id === message.note.id);
      if (!cur) throw new Error('Note no longer exists'); // don't recreate a deleted note
      const edited = new Map(message.note.entries.map((e) => [e.id, e]));
      const entries = cur.entries.map((e) => edited.get(e.id) ?? e);
      return upsertNote({ ...message.note, entries, updatedAt: message.note.updatedAt || Date.now() });
    }
    case 'patchNote': {
      // Single-scalar read-modify-write inside the serialized queue, so a rapid
      // pin+sort (or a cross-surface toggle) can't clobber each other's field.
      const cur = (await loadNotes()).find((n) => n.id === message.id);
      if (!cur) throw new Error('Note no longer exists');
      return upsertNote({ ...cur, ...message.patch, updatedAt: Date.now() });
    }
    case 'deleteNote': {
      const notes = await deleteNote(message.id);
      // Card pruning is best-effort hygiene: the note deletion is already
      // durable, and orphaned card states are inert (decks are built from notes)
      // and get re-pruned on the next delete/import. Don't fail the whole op —
      // that would trigger an optimistic-rollback phantom in the UI.
      await pruneCardsQuietly(notes);
      return notes;
    }
    case 'deleteEntry': {
      const notes = await loadNotes();
      const target = notes.find((n) => n.id === message.noteId);
      if (!target) throw new Error('Note not found');
      const next = {
        ...target,
        entries: target.entries.filter((e) => e.id !== message.entryId),
        updatedAt: Date.now(),
      };
      const all = await upsertNote(next);
      await pruneCardsQuietly(all);
      return all;
    }
    case 'reviewCard': {
      const now = Date.now();
      const cards = review(await loadCards(), message.refId, message.gotIt, now);
      await saveCards(cards);
      await saveStudyLog(bumpLog(await loadStudyLog(), now));
      return cards;
    }
    case 'undoReview': {
      const cards = applyUndo(await loadCards(), message.undo);
      await saveCards(cards);
      return cards;
    }
    case 'suspendCard': {
      const cards = toggleSuspend(await loadCards(), message.refId);
      await saveCards(cards);
      return cards;
    }
    case 'unsuspendAll': {
      const cards = unsuspendAll(await loadCards());
      await saveCards(cards);
      return cards;
    }
    case 'renameTag': {
      const notes = renameTag(await loadNotes(), message.from, message.to);
      await saveNotes(notes);
      return notes;
    }
    case 'tldrFetch':
      return fetchTldr(message.term);
    case 'saveSettings':
      await saveSettings(message.settings);
      return null;
    case 'aiExplain':
      return explainSelection(await loadSettings(), message.text, message.pageTitle);
    case 'aiAutofill':
      return autofillTerm(await loadSettings(), message.term);
    case 'aiAsk':
      return askQuestion(await loadSettings(), message.question);
    case 'aiListModels':
      return listModels(await loadSettings());
    case 'codexPing':
      return pingCodex(await loadSettings());
    case 'codexListModels':
      return listCodexModels(await loadSettings());
    case 'chatSend': {
      const settings = await loadSettings();
      const prompt = buildChatPrompt(
        message.turns,
        message.context,
        message.files,
        message.images?.length ?? 0,
      );
      const controller = new AbortController();
      abortControllers.set(message.requestId, controller);
      try {
        return await chatCodex(
          settings,
          prompt,
          message.model,
          message.effort,
          controller.signal,
          message.images,
        );
      } finally {
        abortControllers.delete(message.requestId);
      }
    }
    case 'chatCancel': {
      abortControllers.get(message.requestId)?.abort();
      return null;
    }
    case 'importData': {
      const notes = mergeNotes(await loadNotes(), message.notes);
      const cards = pruneStates(mergeCards(await loadCards(), message.cards), buildDeck(notes));
      await saveNotes(notes);
      await saveCards(cards);
      return { notes, cards };
    }
  }
}
