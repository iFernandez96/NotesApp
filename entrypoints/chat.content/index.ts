/**
 * On-page Codex chat widget. A draggable bubble, bottom-right of every page,
 * that expands into a chat panel talking to the local Codex CLI (ChatGPT
 * subscription) via the background worker. Renders in a Shadow DOM so page CSS
 * can't touch it. Multiple saved chats, slash commands, page context, a usage
 * readout, and drag-with-grid-snap.
 */
import './style.css';
import type {
  Attachment,
  ChatContext,
  ChatMessage,
  ChatSession,
  ChatTurn,
  ChatUi,
  OutgoingFile,
  OutgoingImage,
} from '@/lib/chat';
import {
  DEFAULT_CHAT_UI,
  KNOWN_SLASH,
  SLASH_HELP,
  appendMessage,
  attachmentKind,
  clampPanelSize,
  deleteSession,
  fromAnchoredPos,
  isLegacyPos,
  makeMessage,
  newSession,
  parseSlash,
  renameSession,
  toAnchoredPos,
  toTurns,
  upsertSession,
} from '@/lib/chat';
import type { CodexModelInfo, CodexReply } from '@/lib/codex';
import { createLogger } from '@/lib/log';
import type { OverlayMessage } from '@/lib/messages';
import { sendMessage } from '@/lib/messages';
import {
  loadChatUi,
  loadChats,
  loadSettings,
  saveChatUi,
  saveChats,
  watchChatUi,
  watchChats,
  watchSettings,
} from '@/lib/storage';
import type { Settings } from '@/lib/types';

const MARGIN = 16;
const MAX_UPLOAD_IMAGE_BYTES = 6 * 1024 * 1024; // skip uploaded images bigger than this
const MAX_FILE_TEXT_CHARS = 100_000; // cap inlined text-file contents
const MAX_PAGE_IMAGES = 20; // cap when scraping the page
const MIN_PAGE_IMAGE_PX = 40; // skip icons/spacers when scraping the page
const GRID = 12; // snap + grid spacing (px)
const GRID_PATCH = 200; // diameter (px) of the localized grid spotlight around the drag handle
const SLOW_AFTER_MS = 4000; // show an elapsed-time hint once a reply takes this long
const log = createLogger('chat-widget');
const uuid = () => crypto.randomUUID();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const host = () => location.hostname;

/** Compact relative time for the chat list (mirrors components/dom.ts's timeAgo, kept local to this bundle). */
function relTime(ts: number): string {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr}h`;
  const d = Math.round(hr / 24);
  if (d < 30) return `${d}d`;
  return new Date(ts).toLocaleDateString();
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function')
      node.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    else if (k in node) (node as any)[k] = v;
    else node.setAttribute(k, String(v));
  }
  node.append(...children.filter((c): c is Node | string => !!c));
  return node;
}

export default defineContentScript({
  matches: ['<all_urls>'],
  cssInjectionMode: 'ui',

  async main(ctx) {
    // The widget renders via a Shadow DOM UI the browser assembles for us —
    // if that (or Widget.init) throws, the bubble just never appears, with
    // nothing visible to the user beyond a console error in this tab's
    // devtools. Log it explicitly so Settings > Copy debug log can surface it.
    window.addEventListener('error', (e) => {
      void log.error('uncaught error', e.message, `${e.filename}:${e.lineno}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
      void log.error('unhandled rejection', e.reason);
    });

    let ui: Awaited<ReturnType<typeof createShadowRootUi<void>>> | null = null;
    let widget: Widget | null = null;
    let mounting = false;

    const mount = async () => {
      if (ui || mounting) return;
      mounting = true;
      try {
        ui = await createShadowRootUi(ctx, {
          name: 'linux-notes-chat',
          position: 'overlay',
          anchor: 'body',
          onMount(container) {
            widget = new Widget(container);
            void widget.init().catch((err) => void log.error('Widget.init failed', err));
          },
        });
        ui.mount();
        void log.debug('mounted on', host());
      } catch (err) {
        void log.error('mount failed', err);
        throw err;
      } finally {
        mounting = false;
      }
    };

    const unmount = () => {
      widget?.destroy();
      widget = null;
      ui?.remove();
      ui = null;
    };

    const apply = (s: Settings) => {
      if (s.chat.enabled && !s.chat.hiddenHosts.includes(host())) void mount();
      else unmount();
    };

    apply(await loadSettings());
    watchSettings(apply);

    // The "Ask GPT about this" context menu deep-links here with a selection.
    browser.runtime.onMessage.addListener((message: OverlayMessage) => {
      if (message?.type !== 'openChat') return;
      void (async () => {
        await mount();
        widget?.openWithSelection(message.selection ?? '');
      })();
    });
  },
});

/** A composed-but-not-yet-sent attachment: display metadata + its outgoing payload. */
interface Pending {
  meta: Attachment;
  image?: OutgoingImage;
  file?: OutgoingFile;
}

/** Read a File's bytes as base64 (no data: prefix). */
function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

/** Heuristic: does this decoded text look like binary junk rather than real text? */
function looksBinary(s: string): boolean {
  if (!s) return false;
  let bad = 0;
  const n = Math.min(s.length, 2000);
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 0 || c === 0xfffd) bad++;
  }
  return bad / n > 0.05;
}

const kindIcon = (k: Attachment['kind']) => (k === 'image' ? '🖼' : k === 'text' ? '📄' : '📎');

/** Last path segment of a URL, for a human-readable attachment name. */
function fileNameFromUrl(url: string): string {
  if (url.startsWith('data:')) return 'pasted-image';
  try {
    const path = new URL(url, location.href).pathname;
    const base = path.split('/').filter(Boolean).pop();
    return base ? decodeURIComponent(base).slice(0, 60) : 'image';
  } catch {
    return 'image';
  }
}

/** Guess an image MIME type from a URL's extension. */
function mimeFromUrl(url: string): string {
  const m = url.split('?')[0].split('#')[0].toLowerCase().match(/\.(png|jpe?g|webp|gif|bmp|svg)$/);
  const ext = m?.[1];
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'bmp') return 'image/bmp';
  return 'image/png';
}

/** The whole chat surface: bubble + panel, sessions, drag, sending. */
class Widget {
  private root: HTMLElement;
  private wrap!: HTMLElement;
  private bubble!: HTMLElement;
  private panel!: HTMLElement;
  private logEl!: HTMLElement;
  private usageEl!: HTMLElement;
  private titleEl!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private menu!: HTMLElement;
  private menuSearchEl: HTMLInputElement | null = null;
  private menuListEl: HTMLElement | null = null;
  private grid!: HTMLElement;
  private ghost!: HTMLElement;
  private resizeHandle!: HTMLElement;
  private jumpBtn!: HTMLElement;
  private thinkingTextEl: HTMLElement | null = null;

  private sessions: ChatSession[] = [];
  private ui: ChatUi = { ...DEFAULT_CHAT_UI };
  private pending: ChatSession | null = null;
  private pendingSelection = '';
  private pendingAtts: Pending[] = [];
  private attachEl!: HTMLInputElement;
  private attBar!: HTMLElement;
  private busy = false;
  private busyStartedAt = 0;
  private busyTimer: ReturnType<typeof setInterval> | null = null;
  private pendingRequestId: string | null = null;
  private nearBottom = true;
  private chatFilter = '';
  private lastReply: CodexReply | null = null;
  private disposers: Array<() => void> = [];
  private sig = { chats: '', ui: '' };

  constructor(container: HTMLElement) {
    this.root = container;
  }

  async init(): Promise<void> {
    [this.sessions, this.ui] = await Promise.all([loadChats(), loadChatUi()]);
    this.sig.chats = JSON.stringify(this.sessions);
    this.sig.ui = JSON.stringify(this.ui);
    this.build();

    // Live-sync from other tabs; skip our own echoes.
    this.disposers.push(
      watchChats((chats) => {
        const s = JSON.stringify(chats);
        if (s === this.sig.chats) return;
        this.sig.chats = s;
        this.sessions = chats;
        this.renderHeader();
        this.renderLog();
      }),
      watchChatUi((next) => {
        const s = JSON.stringify(next);
        if (s === this.sig.ui) return;
        this.sig.ui = s;
        this.ui = next;
        this.syncCollapsed();
      }),
    );

    // Click anywhere outside the widget closes the panel, like most chat
    // widgets. composedPath() (not e.target) is required for correct
    // outside-click detection across a shadow-DOM boundary; capture phase so
    // a page's own document-level stopPropagation() can't silently break it.
    const onDocPointerDown = (e: PointerEvent) => {
      if (this.ui.minimized) return;
      if (this.activeDrag) return;
      if (e.composedPath().includes(this.wrap)) return;
      this.setMinimized(true);
    };
    document.addEventListener('pointerdown', onDocPointerDown, { capture: true });
    this.disposers.push(() =>
      document.removeEventListener('pointerdown', onDocPointerDown, { capture: true }),
    );

    this.syncCollapsed();
    requestAnimationFrame(() => this.place());
    window.addEventListener('resize', this.onResize);
  }

  destroy(): void {
    for (const d of this.disposers) d();
    window.removeEventListener('resize', this.onResize);
    this.stopBusyClock();
    // A mount/unmount cycle (e.g. toggling "Hide on this site") can land
    // mid-drag; force the same cleanup onUp would have done so no pointer
    // capture or drag-visual state lingers into the next mount.
    if (this.activeDrag) {
      try {
        this.activeDrag.handle.releasePointerCapture(this.activeDrag.pointerId);
      } catch {
        /* already released */
      }
      this.grid.classList.remove('show');
      this.ghost.classList.remove('show');
      this.wrap.classList.remove('dragging');
      this.dragMoved = false;
      this.activeDrag = null;
    }
    if (this.activeResizePointerId != null) {
      try {
        this.resizeHandle.releasePointerCapture(this.activeResizePointerId);
      } catch {
        /* already released */
      }
      this.activeResizePointerId = null;
    }
  }

  private onResize = () => this.place();

  /* ------------------------------ persistence ----------------------------- */

  private async persistChats(): Promise<void> {
    this.sig.chats = JSON.stringify(this.sessions);
    await saveChats(this.sessions);
  }

  private async persistUi(): Promise<void> {
    this.sig.ui = JSON.stringify(this.ui);
    await saveChatUi(this.ui);
  }

  /* -------------------------------- sessions ------------------------------ */

  private activeSession(): ChatSession {
    const found = this.ui.activeId ? this.sessions.find((s) => s.id === this.ui.activeId) : null;
    if (found) return found;
    if (!this.pending) this.pending = newSession(Date.now(), uuid());
    return this.pending;
  }

  private switchTo(id: string | null): void {
    this.ui = { ...this.ui, activeId: id };
    this.pending = id ? null : newSession(Date.now(), uuid());
    void this.persistUi();
    this.closeMenu();
    this.nearBottom = true; // fresh view of a (probably different) conversation
    this.renderHeader();
    this.renderLog();
    this.renderUsage(); // model/effort chip is per-chat — must refresh on switch
    this.input.focus();
  }

  /* --------------------------------- build -------------------------------- */

  private build(): void {
    this.bubble = el(
      'button',
      { className: 'bubble', type: 'button', title: 'Codex chat', ariaLabel: 'Open Codex chat' },
      el('span', { className: 'spark' }, '❯_'),
    );

    this.titleEl = el('button', { className: 'title', type: 'button', title: 'Switch chats' });
    this.menu = el('div', { className: 'menu', hidden: true });
    this.logEl = el('div', { className: 'log' });
    this.jumpBtn = el(
      'button',
      { className: 'jumpbtn', type: 'button', title: 'Jump to latest', hidden: true, onclick: () => this.jumpToLatest() },
      '↓ New messages',
    );
    this.usageEl = el('div', { className: 'usage', title: 'Context and rate-limit usage (best-effort)' });

    this.logEl.addEventListener('scroll', () => {
      const nearBottom = this.logEl.scrollHeight - this.logEl.scrollTop - this.logEl.clientHeight < 40;
      if (nearBottom !== this.nearBottom) {
        this.nearBottom = nearBottom;
        this.jumpBtn.hidden = nearBottom;
      }
    });

    this.input = el('textarea', {
      className: 'input',
      rows: 1,
      placeholder: 'Message Codex…  (/help for commands)',
      ariaLabel: 'Message Codex',
    }) as HTMLTextAreaElement;
    this.input.addEventListener('input', () => this.autosize());
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void this.onSubmit();
      }
    });
    this.input.addEventListener('paste', (e) => this.onPaste(e));

    this.sendBtn = el('button', { className: 'send', type: 'button' }) as HTMLButtonElement;
    this.updateSendButton();

    // Attachments: a hidden file picker + composer buttons + a chip bar.
    this.attachEl = el('input', {
      type: 'file',
      multiple: true,
      className: 'fileinput',
      style: 'display:none',
      onchange: () => void this.onFilesPicked(),
    }) as HTMLInputElement;
    this.attBar = el('div', { className: 'attbar', hidden: true });

    const head = el(
      'div',
      { className: 'head' },
      el('span', { className: 'grip', title: 'Drag to move' }, '⠿'),
      this.titleEl,
      el('span', { className: 'spacer' }),
      el('button', { className: 'ic', type: 'button', title: 'New chat', onclick: () => this.newChat() }, '+'),
      el('button', { className: 'ic', type: 'button', title: 'Menu (Ctrl/Cmd+K)', onclick: () => this.toggleMenu() }, '⋯'),
      el('button', { className: 'ic', type: 'button', title: 'Minimize (Esc)', onclick: () => this.setMinimized(true) }, '–'),
    );

    this.resizeHandle = el('div', { className: 'resize-handle', title: 'Resize' });
    this.enableResize();

    this.panel = el(
      'div',
      { className: 'panel', role: 'dialog', 'aria-label': 'Codex chat' },
      head,
      this.menu,
      el('div', { className: 'logwrap' }, this.logEl, this.jumpBtn),
      this.usageEl,
      el(
        'div',
        { className: 'composer' },
        this.attBar,
        el(
          'div',
          { className: 'inputrow' },
          el('button', { className: 'ic', type: 'button', title: 'Attach files', onclick: () => this.attachEl.click() }, '📎'),
          el('button', { className: 'ic', type: 'button', title: 'Attach all images on this page', onclick: () => void this.attachPageImages() }, '🖼'),
          this.input,
          this.sendBtn,
          this.attachEl,
        ),
      ),
      this.resizeHandle,
    );
    this.applySize();

    this.grid = el('div', { className: 'grid' });
    this.grid.style.width = this.grid.style.height = `${GRID_PATCH}px`;
    this.grid.style.backgroundSize = `${GRID}px ${GRID}px`;
    this.ghost = el('div', { className: 'ghost' });
    this.wrap = el('div', { className: 'wrap' }, this.bubble, this.panel);
    this.updateResizeHandleCorner();

    this.root.append(el('div', { className: 'chatroot' }, this.grid, this.ghost, this.wrap));

    this.bubble.addEventListener('click', () => {
      if (!this.dragMoved) this.setMinimized(false);
    });
    this.titleEl.addEventListener('click', () => {
      if (!this.dragMoved) this.toggleMenu();
    });
    // Click away from the menu (but not on its triggers) closes it.
    this.panel.addEventListener('pointerdown', (e) => {
      if (this.menu.hidden) return;
      const t = e.target as HTMLElement;
      if (t.closest('.menu') || t.closest('.title') || t.closest('.ic')) return;
      this.closeMenu();
    });
    // Only fires while the panel is actually visible (panel.hidden gates it),
    // so no extra minimized-check is needed here.
    this.panel.addEventListener('keydown', (e) => this.onPanelKeydown(e));
    this.panel.addEventListener('keyup', (e) => e.stopPropagation());
    this.panel.addEventListener('keypress', (e) => e.stopPropagation());
    this.enableDrag(this.bubble, true);
    this.enableDrag(head, false);

    this.renderHeader();
    this.renderLog();
    this.renderUsage();
  }

  private autosize(): void {
    this.input.style.height = 'auto';
    this.input.style.height = `${Math.min(140, this.input.scrollHeight)}px`;
  }

  /**
   * Isolate the panel's keys from the host page (stopPropagation, since this
   * widget stays mounted far longer than a one-shot overlay) and add the two
   * standard chat-window niceties: Esc closes (menu first if it's open, then
   * the panel), Tab is trapped inside the panel while it's open.
   */
  private onPanelKeydown(e: KeyboardEvent): void {
    e.stopPropagation();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (this.menu.hidden) this.toggleMenu();
      this.menuSearchEl?.focus();
      return;
    }
    if (e.key === 'Escape') {
      if (!this.menu.hidden) {
        this.closeMenu();
        return;
      }
      this.setMinimized(true);
      return;
    }
    if (e.key === 'Tab') {
      const focusables = [...this.panel.querySelectorAll<HTMLElement>('button,input,textarea')].filter(
        (f) => !f.hidden && f.offsetParent !== null,
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  /* -------------------------------- collapse ------------------------------ */

  private setMinimized(min: boolean): void {
    this.ui = { ...this.ui, minimized: min };
    void this.persistUi();
    this.syncCollapsed();
    if (min) this.bubble.focus();
    else this.input.focus();
  }

  private syncCollapsed(): void {
    const min = this.ui.minimized;
    this.wrap.classList.toggle('min', min);
    this.bubble.hidden = !min;
    this.panel.hidden = min;
    this.closeMenu();
    this.updateResizeHandleCorner();
    requestAnimationFrame(() => this.place());
    if (!min) {
      this.renderHeader();
      this.renderLog();
    }
  }

  private jumpToLatest(): void {
    this.nearBottom = true;
    this.jumpBtn.hidden = true;
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  /** Send button doubles as Stop while a request is in flight. */
  private updateSendButton(): void {
    if (this.busy) {
      this.sendBtn.textContent = '⏹';
      this.sendBtn.title = 'Stop';
      this.sendBtn.onclick = () => this.cancelPending();
    } else {
      this.sendBtn.textContent = '↩';
      this.sendBtn.title = 'Send';
      this.sendBtn.onclick = () => void this.onSubmit();
    }
  }

  private cancelPending(): void {
    if (!this.pendingRequestId) return;
    void sendMessage({ type: 'chatCancel', requestId: this.pendingRequestId });
  }

  /** codex exec is a genuinely long-running agentic CLI call — give some
   * sense of progress once a reply is taking a while, beyond the static
   * thinking cursor. */
  private startBusyClock(): void {
    this.busyStartedAt = Date.now();
    this.stopBusyClock();
    this.busyTimer = setInterval(() => {
      if (!this.busy || !this.thinkingTextEl) return;
      const secs = Math.floor((Date.now() - this.busyStartedAt) / 1000);
      this.thinkingTextEl.textContent = secs * 1000 >= SLOW_AFTER_MS ? `  still working… ${secs}s` : '';
    }, 1000);
  }

  private stopBusyClock(): void {
    if (this.busyTimer) {
      clearInterval(this.busyTimer);
      this.busyTimer = null;
    }
    this.thinkingTextEl = null;
  }

  /* --------------------------------- render ------------------------------- */

  private renderHeader(): void {
    const s = this.activeSession();
    this.titleEl.textContent = s.messages.length ? s.title : 'New chat';
  }

  private renderLog(): void {
    const s = this.activeSession();
    const lastIdx = s.messages.length - 1;
    this.logEl.replaceChildren(
      ...(s.messages.length
        ? s.messages.map((m, i) => this.renderMessage(m, i === lastIdx))
        : [el('div', { className: 'empty' }, 'Ask anything. Your page is shared as context. Codex runs on your ChatGPT plan.')]),
    );
    if (this.busy) this.logEl.append(this.thinkingEl());
    this.scrollLog();
  }

  /** Respects nearBottom (a scrolled-up user isn't yanked back down) unless force is set. */
  private scrollLog(force = false): void {
    if (!force && !this.nearBottom) return;
    requestAnimationFrame(() => {
      this.logEl.scrollTop = this.logEl.scrollHeight;
      this.nearBottom = true;
      this.jumpBtn.hidden = true;
    });
  }

  private thinkingEl(): HTMLElement {
    const elapsed = el('span', { className: 'elapsed' });
    this.thinkingTextEl = elapsed;
    return el(
      'div',
      { className: 'msg bot' },
      el(
        'div',
        { className: 'bubbletext thinking' },
        el('span', { className: 'mono' }, '$ '),
        el('span', { className: 'cursor' }, '▌'),
        elapsed,
      ),
    );
  }

  private renderMessage(m: ChatMessage, isLast: boolean): HTMLElement {
    const showBody = m.role === 'assistant' || m.content.trim().length > 0;
    const body = showBody
      ? m.role === 'assistant'
        ? renderRich(m.content)
        : el('div', { className: 'bubbletext' }, m.content)
      : null;
    const atts = m.attachments?.length
      ? el(
          'div',
          { className: 'msgatts' },
          ...m.attachments.map((a) =>
            el('span', { className: 'attchip mini', title: `${a.name} · ${a.kind}` }, `${kindIcon(a.kind)} `, el('span', { className: 'attname' }, a.name)),
          ),
        )
      : null;
    const actions = el(
      'div',
      { className: 'msgactions' },
      copyMsgButton(m.content),
      m.role === 'user'
        ? el('button', { className: 'ic small', type: 'button', title: 'Edit & resend', onclick: () => this.editMessage(m) }, '✎')
        : null,
      m.error
        ? el('button', { className: 'ic small', type: 'button', title: 'Retry', onclick: () => void this.retry(m) }, '↻')
        : null,
      m.role === 'assistant' && !m.error && isLast
        ? el('button', { className: 'ic small', type: 'button', title: 'Regenerate', onclick: () => void this.regenerate() }, '↻')
        : null,
    );
    const cls = `msg ${m.role === 'user' ? 'user' : 'bot'}${m.error ? ' error' : ''}`;
    return el('div', { className: cls }, body, atts, actions);
  }

  private renderUsage(): void {
    // Model/effort is always known (client-side config) and shown first so
    // "what am I talking to" is readily visible from the moment a chat
    // opens, not just after a reply reports usage.
    this.usageEl.replaceChildren(modelEffortChip(this.activeSession()), ...usageChips(this.lastReply));
  }

  /* --------------------------------- menu --------------------------------- */

  private toggleMenu(): void {
    if (!this.menu.hidden) return this.closeMenu();
    this.chatFilter = '';
    this.buildMenu();
    this.menu.hidden = false;
  }

  private closeMenu(): void {
    this.menu.hidden = true;
  }

  /** Rebuilds the whole menu — cheap, and simplest way to stay correct against sessions/active-chat changing while it was closed. */
  private buildMenu(): void {
    const items: HTMLElement[] = [];
    items.push(this.menuItem('＋ New chat', () => this.newChat()));
    if (this.activeSession().messages.length) {
      items.push(this.menuItem('✎ Rename', () => this.renameActive()));
      items.push(this.menuItem('🗑 Delete chat', () => this.deleteActive()));
    }
    items.push(this.menuItem('⊘ Hide on this site', () => void this.hideOnSite()));
    if (this.sessions.length) {
      items.push(el('div', { className: 'menusep' }, 'Chats'));
      // A stable input the list re-renders around (not inside), so typing
      // doesn't lose focus/cursor position on every keystroke.
      this.menuSearchEl = el('input', {
        className: 'menusearch',
        type: 'text',
        placeholder: 'Search chats… (Ctrl/Cmd+K)',
        value: this.chatFilter,
        oninput: () => {
          this.chatFilter = this.menuSearchEl?.value ?? '';
          this.renderChatRows();
        },
      }) as HTMLInputElement;
      items.push(this.menuSearchEl);
      this.menuListEl = el('div', { className: 'menulist' });
      items.push(this.menuListEl);
    } else {
      this.menuSearchEl = null;
      this.menuListEl = null;
    }
    this.menu.replaceChildren(...items);
    this.renderChatRows();
  }

  private renderChatRows(): void {
    if (!this.menuListEl) return;
    const filter = this.chatFilter.trim().toLowerCase();
    const filtered = filter
      ? this.sessions.filter(
          (s) =>
            s.title.toLowerCase().includes(filter) ||
            s.messages.some((m) => m.content.toLowerCase().includes(filter)),
        )
      : this.sessions;
    this.menuListEl.replaceChildren(
      ...(filtered.length
        ? filtered.map((s) => this.chatRow(s))
        : [el('div', { className: 'menuempty' }, 'No chats match.')]),
    );
  }

  private chatRow(s: ChatSession): HTMLElement {
    const active = s.id === this.ui.activeId;
    return el(
      'div',
      { className: `menurow${active ? ' active' : ''}` },
      this.menuItem(s.title, () => this.switchTo(s.id), active),
      el('span', { className: 'menuts' }, relTime(s.updatedAt)),
      el(
        'button',
        {
          className: 'ic small',
          type: 'button',
          title: 'Delete chat',
          onclick: (e: Event) => {
            e.stopPropagation();
            this.deleteChat(s.id);
          },
        },
        '✕',
      ),
    );
  }

  private menuItem(label: string, onClick: () => void, active = false): HTMLElement {
    return el(
      'button',
      { className: `menuitem${active ? ' active' : ''}`, type: 'button', onclick: onClick },
      label,
    );
  }

  private newChat(): void {
    this.switchTo(null);
  }

  private renameActive(): void {
    const s = this.activeSession();
    const name = window.prompt('Rename chat', s.title);
    this.closeMenu();
    if (name == null) return;
    const next = renameSession(s, name, Date.now());
    this.sessions = upsertSession(this.sessions, next);
    void this.persistChats();
    this.renderHeader();
  }

  private deleteActive(): void {
    this.deleteChat(this.activeSession().id);
    this.closeMenu();
  }

  private deleteChat(id: string): void {
    this.sessions = deleteSession(this.sessions, id);
    void this.persistChats();
    if (id === this.ui.activeId) {
      this.switchTo(this.sessions[0]?.id ?? null);
    } else {
      this.renderChatRows();
    }
  }

  private async hideOnSite(): Promise<void> {
    this.closeMenu();
    const settings = await loadSettings();
    const h = host();
    if (settings.chat.hiddenHosts.includes(h)) return;
    const next: Settings = {
      ...settings,
      chat: { ...settings.chat, hiddenHosts: [...settings.chat.hiddenHosts, h] },
    };
    await sendMessage({ type: 'saveSettings', settings: next });
    // watchSettings in main() unmounts us.
  }

  /* -------------------------------- sending ------------------------------- */

  openWithSelection(selection: string): void {
    this.setMinimized(false);
    const sel = selection.trim();
    if (sel) {
      this.pendingSelection = sel;
      this.input.value = this.input.value ? `${this.input.value}\n${sel}` : sel;
      this.autosize();
    }
    this.input.focus();
  }

  private context(): ChatContext {
    const ctx: ChatContext = { url: location.href.split('#')[0], title: document.title || location.hostname };
    if (this.pendingSelection) ctx.selection = this.pendingSelection;
    return ctx;
  }

  /* ------------------------------ attachments ----------------------------- */

  private renderAttBar(): void {
    this.attBar.hidden = this.pendingAtts.length === 0;
    this.attBar.replaceChildren(
      ...this.pendingAtts.map((p) =>
        el(
          'span',
          { className: 'attchip', title: `${p.meta.name} · ${p.meta.kind}` },
          `${kindIcon(p.meta.kind)} `,
          el('span', { className: 'attname' }, p.meta.name),
          el(
            'button',
            {
              className: 'attx',
              type: 'button',
              title: 'Remove',
              onclick: () => {
                this.pendingAtts = this.pendingAtts.filter((x) => x !== p);
                this.renderAttBar();
              },
            },
            '✕',
          ),
        ),
      ),
    );
  }

  private async onFilesPicked(): Promise<void> {
    const files = Array.from(this.attachEl.files ?? []);
    this.attachEl.value = '';
    for (const f of files) await this.addFile(f);
    this.renderAttBar();
    this.input.focus();
  }

  private onPaste(e: ClipboardEvent): void {
    const imgs = Array.from(e.clipboardData?.items ?? []).filter(
      (it) => it.kind === 'file' && it.type.startsWith('image/'),
    );
    if (!imgs.length) return;
    e.preventDefault();
    for (const it of imgs) {
      const f = it.getAsFile();
      if (f) void this.addFile(f).then(() => this.renderAttBar());
    }
  }

  private async addFile(file: File): Promise<void> {
    const kind = attachmentKind(file.type, file.name);
    const mimeType = file.type || 'application/octet-stream';
    const base: Attachment = { id: uuid(), name: file.name || 'file', mimeType, kind, size: file.size, source: 'upload' };
    if (kind === 'image') {
      if (file.size > MAX_UPLOAD_IMAGE_BYTES) {
        this.systemNote(`Skipped "${base.name}" — image over ${Math.round(MAX_UPLOAD_IMAGE_BYTES / 1024 / 1024)}MB.`);
        return;
      }
      const dataBase64 = await fileToBase64(file);
      this.pendingAtts.push({ meta: base, image: { name: base.name, mimeType, dataBase64 } });
      return;
    }
    const content = await file.text().catch(() => '');
    if (content && !looksBinary(content)) {
      this.pendingAtts.push({
        meta: { ...base, kind: 'text' },
        file: { name: base.name, content: content.slice(0, MAX_FILE_TEXT_CHARS) },
      });
    } else {
      this.systemNote(`Attached "${base.name}" by name only — Codex can't read that file type here (images and text files work).`);
      this.pendingAtts.push({ meta: { ...base, kind: 'other' } });
    }
  }

  /** Scrape every reasonably-sized <img> off the page and queue them as attachments. */
  private async attachPageImages(): Promise<void> {
    this.setMinimized(false);
    const found = await this.collectPageImages();
    if (!found.length) {
      this.systemNote('No suitable images found on this page.');
      return;
    }
    this.pendingAtts.push(...found);
    this.renderAttBar();
    this.systemNote(`Attached ${found.length} image${found.length === 1 ? '' : 's'} from this page. Ask away.`);
    this.input.focus();
  }

  private async collectPageImages(): Promise<Pending[]> {
    const seen = new Set<string>();
    const out: Pending[] = [];
    for (const img of Array.from(document.images)) {
      if (out.length >= MAX_PAGE_IMAGES) break;
      const src = img.currentSrc || img.src;
      if (!src || seen.has(src)) continue;
      seen.add(src);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (w && h && (w < MIN_PAGE_IMAGE_PX || h < MIN_PAGE_IMAGE_PX)) continue;
      try {
        const p = await this.pageImageToPending(src);
        if (p) out.push(p);
      } catch (err) {
        void log.debug('page image skipped', src, err);
      }
    }
    return out;
  }

  private async pageImageToPending(src: string): Promise<Pending | null> {
    const name = fileNameFromUrl(src);
    if (src.startsWith('data:')) {
      const comma = src.indexOf(',');
      if (comma === -1) return null;
      const header = src.slice(5, comma);
      const mimeType = header.split(';')[0] || 'image/png';
      const isB64 = /;base64/i.test(header);
      const dataBase64 = isB64 ? src.slice(comma + 1) : btoa(decodeURIComponent(src.slice(comma + 1)));
      const size = Math.floor((dataBase64.length * 3) / 4);
      return { meta: { id: uuid(), name, mimeType, kind: 'image', size, source: 'page' }, image: { name, mimeType, dataBase64 } };
    }
    if (src.startsWith('blob:')) {
      const blob = await (await fetch(src)).blob();
      const mimeType = blob.type || 'image/png';
      const dataBase64 = await fileToBase64(blob);
      return { meta: { id: uuid(), name, mimeType, kind: 'image', size: blob.size, source: 'page' }, image: { name, mimeType, dataBase64 } };
    }
    // http(s): hand the URL to the bridge to download (no browser CORS, tiny payload).
    const mimeType = mimeFromUrl(src);
    return { meta: { id: uuid(), name, mimeType, kind: 'image', size: 0, source: 'page' }, image: { name, mimeType, url: src } };
  }

  private async onSubmit(): Promise<void> {
    if (this.busy) return;
    const raw = this.input.value.trim();

    const slash = parseSlash(raw);
    if (slash) {
      this.input.value = '';
      this.autosize();
      await this.runSlash(slash.cmd, slash.arg);
      return;
    }

    if (!raw && this.pendingAtts.length === 0) return; // nothing to send

    this.input.value = '';
    this.autosize();
    await this.ask(raw);
  }

  private async ask(text: string): Promise<void> {
    // Snapshot + clear the composed attachments; they belong to this one turn.
    const atts = this.pendingAtts;
    this.pendingAtts = [];
    this.renderAttBar();

    let s = this.activeSession();
    const um = makeMessage('user', text, Date.now(), uuid());
    if (atts.length) um.attachments = atts.map((a) => a.meta);
    s = appendMessage(s, um);
    this.sessions = upsertSession(this.sessions, s);
    this.ui = { ...this.ui, activeId: s.id };
    this.pending = null;
    await Promise.all([this.persistChats(), this.persistUi()]);
    this.renderHeader();
    this.nearBottom = true; // the user's own message — always show it
    const images = atts.map((a) => a.image).filter((x): x is OutgoingImage => !!x);
    const files = atts.map((a) => a.file).filter((x): x is OutgoingFile => !!x);
    await this.sendAndAppend(s, toTurns(s.messages), images, files);
  }

  /** Resend the same turns that produced a failed reply, in place of it. */
  private async retry(errorMsg: ChatMessage): Promise<void> {
    const s = this.activeSession();
    const idx = s.messages.findIndex((m) => m.id === errorMsg.id);
    if (idx === -1) return;
    const trimmed: ChatSession = { ...s, messages: s.messages.slice(0, idx) };
    this.sessions = upsertSession(this.sessions, trimmed);
    await this.persistChats();
    this.nearBottom = true;
    await this.sendAndAppend(trimmed, toTurns(trimmed.messages));
  }

  /** Drop the last (successful) assistant reply and ask again from the same turns. */
  private async regenerate(): Promise<void> {
    const s = this.activeSession();
    const last = s.messages[s.messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    const trimmed: ChatSession = { ...s, messages: s.messages.slice(0, -1) };
    this.sessions = upsertSession(this.sessions, trimmed);
    await this.persistChats();
    this.nearBottom = true;
    await this.sendAndAppend(trimmed, toTurns(trimmed.messages));
  }

  /** Remove a user message (and anything after it) and put its text back in the composer to tweak and resend. */
  private editMessage(m: ChatMessage): void {
    const s = this.activeSession();
    const idx = s.messages.findIndex((x) => x.id === m.id);
    if (idx === -1) return;
    const discarding = s.messages.length - idx - 1;
    if (discarding > 0) {
      const noun = discarding === 1 ? 'message' : 'messages';
      if (!window.confirm(`Editing this will remove ${discarding} ${noun} after it. Continue?`)) return;
    }
    const trimmed: ChatSession = { ...s, messages: s.messages.slice(0, idx) };
    this.sessions = upsertSession(this.sessions, trimmed);
    void this.persistChats();
    this.input.value = m.content;
    this.autosize();
    this.renderHeader();
    this.renderLog();
    this.input.focus();
  }

  /**
   * Send `turns` for `session` and append the reply (or an error/cancelled
   * note) to it. Shared by ask/retry/regenerate so Stop, the busy clock, and
   * error handling stay in one place.
   */
  private async sendAndAppend(
    session: ChatSession,
    turns: ChatTurn[],
    images?: OutgoingImage[],
    files?: OutgoingFile[],
  ): Promise<void> {
    this.busy = true;
    this.updateSendButton();
    this.startBusyClock();
    this.renderLog();

    const requestId = uuid();
    this.pendingRequestId = requestId;
    const context = this.context();
    try {
      const reply = await sendMessage<CodexReply>({
        type: 'chatSend',
        requestId,
        turns,
        model: session.model,
        effort: session.effort,
        context,
        images: images?.length ? images : undefined,
        files: files?.length ? files : undefined,
      });
      this.pendingSelection = '';
      this.lastReply = reply;
      const cur = this.sessions.find((x) => x.id === session.id) ?? session;
      const next = {
        ...appendMessage(cur, makeMessage('assistant', reply.text, Date.now(), uuid())),
        threadId: reply.threadId ?? cur.threadId,
      };
      this.sessions = upsertSession(this.sessions, next);
      await this.persistChats();
    } catch (err) {
      const cancelled = err instanceof Error && err.message === 'Cancelled';
      if (!cancelled) void log.error('chatSend failed', err);
      const cur = this.sessions.find((x) => x.id === session.id) ?? session;
      const msg = err instanceof Error ? err.message : 'Request failed';
      const bubble = {
        ...makeMessage('assistant', cancelled ? 'Cancelled' : `⚠️ ${msg}`, Date.now(), uuid()),
        error: !cancelled,
      };
      this.sessions = upsertSession(this.sessions, appendMessage(cur, bubble));
      await this.persistChats();
    } finally {
      this.busy = false;
      this.pendingRequestId = null;
      this.stopBusyClock();
      this.updateSendButton();
      this.renderLog();
      this.renderUsage();
    }
  }

  private async runSlash(cmd: string, arg: string): Promise<void> {
    switch (cmd) {
      case 'help':
        this.systemNote(SLASH_HELP.map((c) => `${c.usage} — ${c.help}`).join('\n'));
        return;
      case 'new':
        this.newChat();
        return;
      case 'clear': {
        const s = this.activeSession();
        if (s.messages.length) {
          this.sessions = deleteSession(this.sessions, s.id);
          await this.persistChats();
        }
        this.switchTo(null);
        return;
      }
      case 'model': {
        const s = this.activeSession();
        if (!arg) {
          this.systemNote(`Model: ${s.model || '(account default)'}. Set with /model <name>.`);
          await this.listModels();
          return;
        }
        const next = { ...s, model: arg, updatedAt: Date.now() };
        this.sessions = upsertSession(this.sessions, next);
        if (!this.ui.activeId) {
          this.ui = { ...this.ui, activeId: next.id };
          this.pending = null;
          await this.persistUi();
        }
        await this.persistChats();
        this.renderUsage();
        this.systemNote(`Model set to ${arg} for this chat.`);
        return;
      }
      case 'effort': {
        const s = this.activeSession();
        if (!arg) {
          this.systemNote(`Reasoning effort: ${s.effort || '(account default)'}. Set with /effort <level>, e.g. low/medium/high.`);
          return;
        }
        const next = { ...s, effort: arg, updatedAt: Date.now() };
        this.sessions = upsertSession(this.sessions, next);
        if (!this.ui.activeId) {
          this.ui = { ...this.ui, activeId: next.id };
          this.pending = null;
          await this.persistUi();
        }
        await this.persistChats();
        this.renderUsage();
        this.systemNote(`Reasoning effort set to ${arg} for this chat.`);
        return;
      }
      case 'rename':
        if (arg) {
          const s = this.activeSession();
          this.sessions = upsertSession(this.sessions, renameSession(s, arg, Date.now()));
          await this.persistChats();
          this.renderHeader();
        }
        return;
      case 'delete':
        this.deleteActive();
        return;
      case 'status':
        this.systemNote(statusText(this.lastReply));
        return;
      case 'compact':
        await this.compact();
        return;
      case 'images':
        await this.attachPageImages();
        return;
      default:
        this.systemNote(
          KNOWN_SLASH.has(cmd) ? `/${cmd} isn't available here.` : `Unknown command /${cmd}. Try /help.`,
        );
    }
  }

  /** Show an inline, non-persisted assistant-style note in the log. */
  private systemNote(text: string): void {
    this.logEl.append(el('div', { className: 'msg note' }, el('div', { className: 'bubbletext' }, text)));
    this.scrollLog();
  }

  /** Fetch and show the full Codex model catalog (`/model` with no argument). */
  private async listModels(): Promise<void> {
    let models: CodexModelInfo[];
    try {
      models = await sendMessage<CodexModelInfo[]>({ type: 'codexListModels' });
    } catch (err) {
      this.systemNote(`Could not list available models: ${err instanceof Error ? err.message : 'unknown error'}`);
      return;
    }
    if (!models.length) {
      this.systemNote('No models reported.');
      return;
    }
    const lines = models.map((m) => `${m.slug} — ${m.name}${m.defaultEffort ? ` (default effort: ${m.defaultEffort})` : ''}`);
    this.systemNote(`Available models (/model <slug> to switch):\n${lines.join('\n')}`);
  }

  private async compact(): Promise<void> {
    const s = this.activeSession();
    if (s.messages.length < 2) {
      this.systemNote('Nothing to compact yet.');
      return;
    }
    this.busy = true;
    this.updateSendButton();
    this.startBusyClock();
    const requestId = uuid();
    this.pendingRequestId = requestId;
    this.renderLog();
    try {
      const reply = await sendMessage<CodexReply>({
        type: 'chatSend',
        requestId,
        turns: [
          ...toTurns(s.messages),
          {
            role: 'user',
            content:
              'Summarize our conversation so far as a compact briefing I can keep as context: key facts, decisions, and open threads. Be terse.',
          },
        ],
        model: s.model,
        effort: s.effort,
      });
      const summary = makeMessage('assistant', `📎 Summary of earlier conversation:\n\n${reply.text}`, Date.now(), uuid());
      const compacted: ChatSession = { ...s, messages: [summary], updatedAt: Date.now() };
      this.sessions = upsertSession(this.sessions, compacted);
      await this.persistChats();
    } catch (err) {
      void log.error('compact failed', err);
      this.systemNote(err instanceof Error ? err.message : 'Compact failed');
    } finally {
      this.busy = false;
      this.pendingRequestId = null;
      this.stopBusyClock();
      this.updateSendButton();
      this.renderLog();
    }
  }

  /* ---------------------------------- drag -------------------------------- */

  private dragMoved = false;
  private activeDrag: { handle: HTMLElement; pointerId: number } | null = null;

  private enableDrag(handle: HTMLElement, isBubble: boolean): void {
    let startX = 0;
    let startY = 0;
    let offX = 0;
    let offY = 0;
    let dragging = false;
    // Pointermove can fire far more often than the display paints; coalesce
    // the actual style writes to one requestAnimationFrame per paint instead
    // of doing them synchronously on every event.
    let pendingEvent: PointerEvent | null = null;
    let rafId = 0;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (!isBubble && (e.target as HTMLElement).closest('.ic')) return; // let header buttons click
      dragging = true;
      this.dragMoved = false;
      this.activeDrag = { handle, pointerId: e.pointerId };
      const rect = this.wrap.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      offX = e.clientX - rect.left;
      offY = e.clientY - rect.top;
      handle.setPointerCapture(e.pointerId);
      this.ghost.style.width = `${rect.width}px`;
      this.ghost.style.height = `${rect.height}px`;
    };

    const applyMove = (e: PointerEvent) => {
      const rect = this.wrap.getBoundingClientRect();
      const x = clamp(e.clientX - offX, MARGIN, window.innerWidth - rect.width - MARGIN);
      const y = clamp(e.clientY - offY, MARGIN, window.innerHeight - rect.height - MARGIN);
      this.wrap.style.left = `${x}px`;
      this.wrap.style.top = `${y}px`;
      const snap = this.snap(x, y, rect.width, rect.height);
      this.ghost.style.left = `${snap.x}px`;
      this.ghost.style.top = `${snap.y}px`;
      // Grid patch follows the live (unsnapped) position, centered on the
      // wrap. The backgroundPosition counter-offset keeps the rendered grid
      // lines anchored to real viewport coordinates — otherwise the pattern
      // would translate with the moving patch box instead of representing
      // actual snap points.
      const gLeft = x + rect.width / 2 - GRID_PATCH / 2;
      const gTop = y + rect.height / 2 - GRID_PATCH / 2;
      this.grid.style.left = `${gLeft}px`;
      this.grid.style.top = `${gTop}px`;
      this.grid.style.backgroundPosition = `${-gLeft}px ${-gTop}px`;
    };

    const onMove = (e: PointerEvent) => {
      if (!dragging) return;
      if (Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) > 4) {
        if (!this.dragMoved) {
          this.dragMoved = true;
          this.grid.classList.add('show');
          this.ghost.classList.add('show');
          this.wrap.classList.add('dragging');
        }
      }
      if (!this.dragMoved) return;
      pendingEvent = e;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (dragging && pendingEvent) applyMove(pendingEvent);
      });
    };

    const onUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      this.activeDrag = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      if (!this.dragMoved) return;
      const rect = this.wrap.getBoundingClientRect();
      const snap = this.snap(rect.left, rect.top, rect.width, rect.height);
      this.wrap.style.left = `${snap.x}px`;
      this.wrap.style.top = `${snap.y}px`;
      this.grid.classList.remove('show');
      this.ghost.classList.remove('show');
      this.wrap.classList.remove('dragging');
      this.ui = {
        ...this.ui,
        pos: toAnchoredPos(snap.x, snap.y, rect.width, rect.height, window.innerWidth, window.innerHeight),
      };
      void this.persistUi();
      this.updateResizeHandleCorner();
    };

    handle.addEventListener('pointerdown', onDown);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  }

  private snap(x: number, y: number, w: number, h: number) {
    const sx = clamp(Math.round(x / GRID) * GRID, MARGIN, window.innerWidth - w - MARGIN);
    const sy = clamp(Math.round(y / GRID) * GRID, MARGIN, window.innerHeight - h - MARGIN);
    return { x: sx, y: sy };
  }

  /* --------------------------------- resize -------------------------------- */

  private activeResizePointerId: number | null = null;

  /** The resize handle sits on the corner facing AWAY from the anchor, so it always grows toward open screen space. */
  private resizeHandleCorner(): { cornerX: 'left' | 'right'; cornerY: 'top' | 'bottom' } {
    const anchorX = this.ui.pos?.anchorX ?? 'right';
    const anchorY = this.ui.pos?.anchorY ?? 'bottom';
    return { cornerX: anchorX === 'left' ? 'right' : 'left', cornerY: anchorY === 'top' ? 'bottom' : 'top' };
  }

  private updateResizeHandleCorner(): void {
    const { cornerX, cornerY } = this.resizeHandleCorner();
    this.resizeHandle.className = `resize-handle corner-${cornerY[0]}${cornerX[0]}`;
  }

  /** Re-clamp the persisted/dragged size against the live viewport; null (default) needs no clamping. */
  private applySize(): void {
    if (this.ui.size) {
      const size = clampPanelSize(this.ui.size, window.innerWidth, window.innerHeight, MARGIN);
      this.panel.style.width = `${size.width}px`;
      this.panel.style.height = `${size.height}px`;
    } else {
      this.panel.style.width = '';
      this.panel.style.height = '';
    }
  }

  private enableResize(): void {
    let startX = 0;
    let startY = 0;
    let startW = 0;
    let startH = 0;
    let resizing = false;
    let pendingEvent: PointerEvent | null = null;
    let rafId = 0;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      resizing = true;
      this.activeResizePointerId = e.pointerId;
      const rect = this.panel.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      startW = rect.width;
      startH = rect.height;
      this.resizeHandle.setPointerCapture(e.pointerId);
      e.preventDefault(); // avoid selecting page text while dragging
    };

    const applyResize = (e: PointerEvent) => {
      const { cornerX, cornerY } = this.resizeHandleCorner();
      // Handle is opposite the anchor: dragging it away from the anchored
      // corner grows the panel; dragging toward it shrinks. Which raw delta
      // sign means "grow" depends on which side the handle is on.
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      const widthDelta = cornerX === 'left' ? -dx : dx;
      const heightDelta = cornerY === 'top' ? -dy : dy;
      const size = clampPanelSize(
        { width: startW + widthDelta, height: startH + heightDelta },
        window.innerWidth,
        window.innerHeight,
        MARGIN,
      );
      // Update in-memory (not persisted yet — that's onUp's job) BEFORE
      // calling place(): place() calls applySize(), which sets the panel's
      // width/height from this.ui.size — if we set the style directly here
      // instead, place()'s applySize() would immediately overwrite it back
      // to the last-persisted (stale) size, undoing every resize frame.
      this.ui = { ...this.ui, size };
      // The anchored corner (not the handle's corner) must stay fixed on
      // screen — place() computes wrap's x/y from the anchor using the
      // panel's current size, so calling it after every size change
      // achieves exactly that "grow outward from the anchor" behavior.
      this.place();
    };

    const onMove = (e: PointerEvent) => {
      if (!resizing) return;
      pendingEvent = e;
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (resizing && pendingEvent) applyResize(pendingEvent);
      });
    };

    const onUp = (e: PointerEvent) => {
      if (!resizing) return;
      resizing = false;
      this.activeResizePointerId = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        this.resizeHandle.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      this.ui = {
        ...this.ui,
        size: { width: this.panel.offsetWidth, height: this.panel.offsetHeight },
      };
      void this.persistUi();
    };

    this.resizeHandle.addEventListener('pointerdown', onDown);
    this.resizeHandle.addEventListener('pointermove', onMove);
    this.resizeHandle.addEventListener('pointerup', onUp);
    this.resizeHandle.addEventListener('pointercancel', onUp);
  }

  /** Position the wrap: persisted spot, or default bottom-right, clamped. */
  private place(): void {
    this.applySize();
    const rect = this.wrap.getBoundingClientRect();
    const w = rect.width || 60;
    const h = rect.height || 60;
    let pos = this.ui.pos;
    // Migrate a pre-anchoring absolute {x,y} (from before this fix) into the
    // corner-relative shape once, instead of silently resetting it to default.
    if (pos && isLegacyPos(pos)) {
      pos = toAnchoredPos(pos.x, pos.y, w, h, window.innerWidth, window.innerHeight);
      this.ui = { ...this.ui, pos };
      void this.persistUi();
    }
    let x: number;
    let y: number;
    if (pos) {
      ({ x, y } = fromAnchoredPos(pos, w, h, window.innerWidth, window.innerHeight));
    } else {
      x = window.innerWidth - w - MARGIN;
      y = window.innerHeight - h - MARGIN;
    }
    x = clamp(x, MARGIN, Math.max(MARGIN, window.innerWidth - w - MARGIN));
    y = clamp(y, MARGIN, Math.max(MARGIN, window.innerHeight - h - MARGIN));
    this.wrap.style.left = `${x}px`;
    this.wrap.style.top = `${y}px`;
  }
}

/* -------------------------------- rendering ------------------------------- */

/** Copy an entire message (not just a code block) — useful for the prose half of an answer too. */
function copyMsgButton(content: string): HTMLElement {
  const btn = el('button', { className: 'ic small', type: 'button', title: 'Copy message' }, '⧉');
  btn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(content);
    btn.textContent = '✓';
    setTimeout(() => (btn.textContent = '⧉'), 1000);
  });
  return btn;
}

/** Minimal markdown: fenced code blocks (copyable) + inline code. */
function renderRich(text: string): HTMLElement {
  const box = el('div', { className: 'bubbletext rich' });
  text.split('```').forEach((seg, i) => {
    if (i % 2 === 0) {
      if (!seg.trim()) return;
      const parts = seg.replace(/^\n+|\n+$/g, '').split(/`([^`\n]+)`/g);
      box.append(
        el(
          'div',
          { className: 'prose' },
          ...parts.map((p, j) => (j % 2 === 1 ? el('code', { className: 'inlinecode' }, p) : p)),
        ),
      );
    } else {
      const code = seg.replace(/^[a-z0-9+-]*\n/i, '').replace(/\n+$/, '');
      if (!code) return;
      const copy = el('button', { className: 'copy', type: 'button', title: 'Copy' }, '⧉');
      copy.addEventListener('click', () => {
        void navigator.clipboard?.writeText(code);
        copy.textContent = '✓';
        setTimeout(() => (copy.textContent = '⧉'), 1000);
      });
      box.append(el('div', { className: 'codeblock' }, el('pre', {}, code), copy));
    }
  });
  return box;
}

/**
 * Always-visible "what am I talking to" chip: model + reasoning effort for
 * the active chat. Both are known client-side (session override, or the
 * account/codex-config default) so this never has to wait for a reply.
 */
function modelEffortChip(session: ChatSession): HTMLElement {
  const model = session.model?.trim() || 'default';
  const effort = session.effort?.trim() || 'default';
  return chip(`${model} · ${effort} effort`, 'chip-model');
}

/** Compact usage chips from the last reply; empty when nothing was reported. */
function usageChips(reply: CodexReply | null): HTMLElement[] {
  const chips: HTMLElement[] = [];
  const u = reply?.usage;
  if (u?.contextUsedPercent != null) chips.push(chip(`ctx ${u.contextUsedPercent}%`));
  else if (u?.totalTokens != null) chips.push(chip(`${fmtTokens(u.totalTokens)} tok`));
  for (const w of reply?.rateLimits?.windows ?? []) {
    if (w.usedPercent != null) chips.push(chip(`${w.label ?? 'limit'} ${Math.round(w.usedPercent)}%`));
  }
  return chips;
}

function chip(text: string, extraClass?: string): HTMLElement {
  return el('span', { className: extraClass ? `chip ${extraClass}` : 'chip' }, text);
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function statusText(reply: CodexReply | null): string {
  if (!reply) return 'No usage reported yet — send a message first.';
  const u = reply.usage;
  const lines: string[] = [];
  if (u) {
    const bits: string[] = [];
    if (u.inputTokens != null) bits.push(`in ${u.inputTokens}`);
    if (u.outputTokens != null) bits.push(`out ${u.outputTokens}`);
    if (u.contextWindow != null) bits.push(`window ${fmtTokens(u.contextWindow)}`);
    if (u.contextUsedPercent != null) bits.push(`context ${u.contextUsedPercent}%`);
    if (bits.length) lines.push(`Tokens: ${bits.join(' · ')}`);
  }
  for (const w of reply.rateLimits?.windows ?? []) {
    const parts: string[] = [];
    if (w.usedPercent != null) parts.push(`${Math.round(w.usedPercent)}% used`);
    if (w.resetsInSeconds != null) parts.push(`resets in ${fmtDuration(w.resetsInSeconds)}`);
    if (parts.length) lines.push(`${w.label ?? 'limit'}: ${parts.join(', ')}`);
  }
  return lines.length ? lines.join('\n') : 'Codex did not report usage for this turn.';
}

function fmtDuration(secs: number): string {
  if (secs < 3600) return `${Math.round(secs / 60)}m`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h`;
  return `${Math.round(secs / 86400)}d`;
}
