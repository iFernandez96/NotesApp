/**
 * On-page Codex chat widget. A draggable bubble, bottom-right of every page,
 * that expands into a chat panel talking to the local Codex CLI (ChatGPT
 * subscription) via the background worker. Renders in a Shadow DOM so page CSS
 * can't touch it. Multiple saved chats, slash commands, page context, a usage
 * readout, and drag-with-grid-snap.
 */
import './style.css';
import type { ChatContext, ChatMessage, ChatSession, ChatUi } from '@/lib/chat';
import {
  DEFAULT_CHAT_UI,
  KNOWN_SLASH,
  SLASH_HELP,
  appendMessage,
  deleteSession,
  makeMessage,
  newSession,
  parseSlash,
  renameSession,
  toTurns,
  upsertSession,
} from '@/lib/chat';
import type { CodexReply } from '@/lib/codex';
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
const GRID = 24; // snap + grid spacing (px)
const log = createLogger('chat-widget');
const uuid = () => crypto.randomUUID();
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const host = () => location.hostname;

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
  private menu!: HTMLElement;
  private grid!: HTMLElement;
  private ghost!: HTMLElement;

  private sessions: ChatSession[] = [];
  private ui: ChatUi = { ...DEFAULT_CHAT_UI };
  private pending: ChatSession | null = null;
  private pendingSelection = '';
  private busy = false;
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

    this.syncCollapsed();
    requestAnimationFrame(() => this.place());
    window.addEventListener('resize', this.onResize);
  }

  destroy(): void {
    for (const d of this.disposers) d();
    window.removeEventListener('resize', this.onResize);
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
    this.renderHeader();
    this.renderLog();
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
    this.usageEl = el('div', { className: 'usage', title: 'Context and rate-limit usage (best-effort)' });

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

    const head = el(
      'div',
      { className: 'head' },
      el('span', { className: 'grip', title: 'Drag to move' }, '⠿'),
      this.titleEl,
      el('span', { className: 'spacer' }),
      el('button', { className: 'ic', type: 'button', title: 'New chat', onclick: () => this.newChat() }, '+'),
      el('button', { className: 'ic', type: 'button', title: 'Menu', onclick: () => this.toggleMenu() }, '⋯'),
      el('button', { className: 'ic', type: 'button', title: 'Minimize', onclick: () => this.setMinimized(true) }, '–'),
    );

    this.panel = el(
      'div',
      { className: 'panel', role: 'dialog', 'aria-label': 'Codex chat' },
      head,
      this.menu,
      this.logEl,
      this.usageEl,
      el(
        'div',
        { className: 'inputrow' },
        this.input,
        el('button', { className: 'send', type: 'button', title: 'Send', onclick: () => void this.onSubmit() }, '↩'),
      ),
    );

    this.grid = el('div', { className: 'grid' });
    this.ghost = el('div', { className: 'ghost' });
    this.wrap = el('div', { className: 'wrap' }, this.bubble, this.panel);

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

  /* -------------------------------- collapse ------------------------------ */

  private setMinimized(min: boolean): void {
    this.ui = { ...this.ui, minimized: min };
    void this.persistUi();
    this.syncCollapsed();
    if (!min) this.input.focus();
  }

  private syncCollapsed(): void {
    const min = this.ui.minimized;
    this.wrap.classList.toggle('min', min);
    this.bubble.hidden = !min;
    this.panel.hidden = min;
    this.closeMenu();
    requestAnimationFrame(() => this.place());
    if (!min) {
      this.renderHeader();
      this.renderLog();
    }
  }

  /* --------------------------------- render ------------------------------- */

  private renderHeader(): void {
    const s = this.activeSession();
    this.titleEl.textContent = s.messages.length ? s.title : 'New chat';
  }

  private renderLog(): void {
    const s = this.activeSession();
    this.logEl.replaceChildren(
      ...(s.messages.length
        ? s.messages.map((m) => this.renderMessage(m))
        : [el('div', { className: 'empty' }, 'Ask anything. Your page is shared as context. Codex runs on your ChatGPT plan.')]),
    );
    if (this.busy) this.logEl.append(this.thinkingEl());
    this.scrollLog();
  }

  private scrollLog(): void {
    requestAnimationFrame(() => {
      this.logEl.scrollTop = this.logEl.scrollHeight;
    });
  }

  private thinkingEl(): HTMLElement {
    return el(
      'div',
      { className: 'msg bot' },
      el('div', { className: 'bubbletext thinking' }, el('span', { className: 'mono' }, '$ '), el('span', { className: 'cursor' }, '▌')),
    );
  }

  private renderMessage(m: ChatMessage): HTMLElement {
    const body = m.role === 'assistant' ? renderRich(m.content) : el('div', { className: 'bubbletext' }, m.content);
    return el('div', { className: `msg ${m.role === 'user' ? 'user' : 'bot'}` }, body);
  }

  private renderUsage(): void {
    this.usageEl.replaceChildren(...usageChips(this.lastReply));
  }

  /* --------------------------------- menu --------------------------------- */

  private toggleMenu(): void {
    if (!this.menu.hidden) return this.closeMenu();
    const items: HTMLElement[] = [];
    items.push(this.menuItem('＋ New chat', () => this.newChat()));
    if (this.activeSession().messages.length) {
      items.push(this.menuItem('✎ Rename', () => this.renameActive()));
      items.push(this.menuItem('🗑 Delete chat', () => this.deleteActive()));
    }
    items.push(this.menuItem('⊘ Hide on this site', () => void this.hideOnSite()));
    if (this.sessions.length) {
      items.push(el('div', { className: 'menusep' }, 'Chats'));
      for (const s of this.sessions) {
        const active = s.id === this.ui.activeId;
        items.push(
          this.menuItem(`${active ? '• ' : ''}${s.title}`, () => this.switchTo(s.id), active),
        );
      }
    }
    this.menu.replaceChildren(...items);
    this.menu.hidden = false;
  }

  private closeMenu(): void {
    this.menu.hidden = true;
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
    const s = this.activeSession();
    this.closeMenu();
    this.sessions = deleteSession(this.sessions, s.id);
    void this.persistChats();
    this.switchTo(this.sessions[0]?.id ?? null);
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

  private async onSubmit(): Promise<void> {
    if (this.busy) return;
    const raw = this.input.value.trim();
    if (!raw) return;

    const slash = parseSlash(raw);
    if (slash) {
      this.input.value = '';
      this.autosize();
      await this.runSlash(slash.cmd, slash.arg);
      return;
    }

    this.input.value = '';
    this.autosize();
    await this.ask(raw);
  }

  private async ask(text: string): Promise<void> {
    let s = this.activeSession();
    s = appendMessage(s, makeMessage('user', text, Date.now(), uuid()));
    this.sessions = upsertSession(this.sessions, s);
    this.ui = { ...this.ui, activeId: s.id };
    this.pending = null;
    await Promise.all([this.persistChats(), this.persistUi()]);
    this.renderHeader();
    this.busy = true;
    this.renderLog();

    const context = this.context();
    try {
      const reply = await sendMessage<CodexReply>({
        type: 'chatSend',
        turns: toTurns(s.messages),
        model: s.model,
        context,
      });
      this.pendingSelection = '';
      this.lastReply = reply;
      const cur = this.sessions.find((x) => x.id === s.id) ?? s;
      const next = {
        ...appendMessage(cur, makeMessage('assistant', reply.text, Date.now(), uuid())),
        threadId: reply.threadId ?? cur.threadId,
      };
      this.sessions = upsertSession(this.sessions, next);
      await this.persistChats();
    } catch (err) {
      void log.error('chatSend failed', err);
      const cur = this.sessions.find((x) => x.id === s.id) ?? s;
      const msg = err instanceof Error ? err.message : 'Request failed';
      this.sessions = upsertSession(
        this.sessions,
        appendMessage(cur, makeMessage('assistant', `⚠️ ${msg}`, Date.now(), uuid())),
      );
      await this.persistChats();
    } finally {
      this.busy = false;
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
        this.systemNote(`Model set to ${arg} for this chat.`);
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

  private async compact(): Promise<void> {
    const s = this.activeSession();
    if (s.messages.length < 2) {
      this.systemNote('Nothing to compact yet.');
      return;
    }
    this.busy = true;
    this.renderLog();
    try {
      const reply = await sendMessage<CodexReply>({
        type: 'chatSend',
        turns: [
          ...toTurns(s.messages),
          {
            role: 'user',
            content:
              'Summarize our conversation so far as a compact briefing I can keep as context: key facts, decisions, and open threads. Be terse.',
          },
        ],
        model: s.model,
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
      this.renderLog();
    }
  }

  /* ---------------------------------- drag -------------------------------- */

  private dragMoved = false;

  private enableDrag(handle: HTMLElement, isBubble: boolean): void {
    let startX = 0;
    let startY = 0;
    let offX = 0;
    let offY = 0;
    let dragging = false;

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (!isBubble && (e.target as HTMLElement).closest('.ic')) return; // let header buttons click
      dragging = true;
      this.dragMoved = false;
      const rect = this.wrap.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      offX = e.clientX - rect.left;
      offY = e.clientY - rect.top;
      handle.setPointerCapture(e.pointerId);
      this.ghost.style.width = `${rect.width}px`;
      this.ghost.style.height = `${rect.height}px`;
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
      const rect = this.wrap.getBoundingClientRect();
      const x = clamp(e.clientX - offX, MARGIN, window.innerWidth - rect.width - MARGIN);
      const y = clamp(e.clientY - offY, MARGIN, window.innerHeight - rect.height - MARGIN);
      this.wrap.style.left = `${x}px`;
      this.wrap.style.top = `${y}px`;
      const snap = this.snap(x, y, rect.width, rect.height);
      this.ghost.style.left = `${snap.x}px`;
      this.ghost.style.top = `${snap.y}px`;
    };

    const onUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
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
      this.ui = { ...this.ui, pos: { x: snap.x, y: snap.y } };
      void this.persistUi();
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

  /** Position the wrap: persisted spot, or default bottom-right, clamped. */
  private place(): void {
    const rect = this.wrap.getBoundingClientRect();
    const w = rect.width || 60;
    const h = rect.height || 60;
    let x: number;
    let y: number;
    if (this.ui.pos) {
      x = this.ui.pos.x;
      y = this.ui.pos.y;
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

function chip(text: string): HTMLElement {
  return el('span', { className: 'chip' }, text);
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
