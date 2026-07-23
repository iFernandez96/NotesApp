/** Tiny DOM helpers — no framework, no JSX. */

type Child = Node | string | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === 'dataset') {
      Object.assign(el.dataset, value);
    } else if (key in el && key !== 'list' && key !== 'form') {
      // Property assignment keeps booleans (checked, disabled) working
      (el as any)[key] = value;
    } else {
      el.setAttribute(key, String(value));
    }
  }
  el.append(...children.filter((c): c is Node | string => c != null && c !== false));
  return el;
}

export function clear(el: Element): void {
  el.replaceChildren();
}

/** Honor the OS "reduce motion" setting. JS animations must take the sync path. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Briefly depress a button so a keyboard shortcut visibly fires its control. */
export function pressEcho(btn: Element | null | undefined): void {
  if (!btn) return;
  btn.classList.add('kpress');
  setTimeout(() => btn.classList.remove('kpress'), 130);
}

/**
 * View-scoped keyboard shortcuts: listens on document (works with nothing
 * focused) and removes itself once the view element leaves the DOM.
 */
export function viewKeys(el: HTMLElement, handler: (e: KeyboardEvent) => void): void {
  const fn = (e: KeyboardEvent) => {
    if (!el.isConnected) {
      document.removeEventListener('keydown', fn);
      return;
    }
    handler(e);
  };
  document.addEventListener('keydown', fn);
}

/** True when the event originates from a place where typing happens. */
export function inField(e: KeyboardEvent): boolean {
  return /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName);
}

/** Inline SVG icon. Paths are 24x24 viewBox, stroke-based. */
export function icon(name: keyof typeof PATHS, size = 16): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}

const PATHS = {
  copy: 'M8 8h12v12H8zM8 8V4h12v12h-4',
  check: 'M4 12l6 6L20 6',
  close: 'M6 6l12 12M18 6L6 18',
  plus: 'M12 5v14M5 12h14',
  back: 'M15 18l-6-6 6-6',
  trash: 'M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13M10 11v6M14 11v6',
  edit: 'M4 20h4L20 8l-4-4L4 16v4zM14 6l4 4',
  expand: 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7',
  sidebar: 'M4 4h16v16H4zM15 4v16',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2.1-1.2L14 3h-4l-.5 2.7a7 7 0 0 0-2.1 1.2l-2.3-1-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2.1 1.2L10 21h4l.5-2.7a7 7 0 0 0 2.1-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z',
  spark: 'M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8',
  pin: 'M12 3l2.5 6.2 6.5 .8-5 4.4 1.6 6.6L12 17.5 6.4 21 8 14.4 3 10l6.5-.8z',
  sort: 'M4 6h16M4 12h10M4 18h6',
  external: 'M14 4h6v6M20 4l-8 8M11 6H5v13h13v-6',
} as const;

let toastTimer: ReturnType<typeof setTimeout> | undefined;

export interface ToastAction {
  label: string;
  run: () => void;
}

/** One persistent ARIA live region; a pre-populated region often isn't announced. */
function liveRegion(): HTMLElement {
  let el = document.getElementById('live-region');
  if (!el) {
    el = h('div', { id: 'live-region', className: 'sr-only', ariaAtomic: 'true' });
    document.body.append(el);
  }
  return el;
}

/**
 * Transient bottom toast, shared across views. With an action (e.g. Undo)
 * it stays longer and becomes clickable. Errors are announced assertively.
 */
export function toast(message: string, kind: 'ok' | 'err' = 'ok', action?: ToastAction): void {
  // Announce via a live region that already exists in the DOM, updated after connect
  const region = liveRegion();
  region.setAttribute('aria-live', kind === 'err' ? 'assertive' : 'polite');
  region.textContent = '';
  requestAnimationFrame(() => {
    region.textContent = message;
  });

  document.querySelector('.toast')?.remove();
  const el = h('div', { className: `toast toast-${kind}` }, message);
  if (action) {
    el.classList.add('toast-action');
    el.append(
      h(
        'button',
        {
          className: 'toastbtn',
          onclick: () => {
            el.remove();
            action.run();
          },
        },
        action.label,
      ),
    );
  }
  document.body.append(el);
  requestAnimationFrame(() => el.classList.add('toast-in'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(
    () => {
      el.classList.remove('toast-in');
      setTimeout(() => el.remove(), 250);
    },
    action ? 6000 : kind === 'err' ? 4000 : 2200,
  );
}

/** How long a copy acknowledgment holds. Shared so the button + $ flip stay in sync. */
export const COPY_ACK_MS = 1200;

/**
 * A copy button that acknowledges at the trigger: the icon morphs to a check
 * and greens for a beat. Catches clipboard failures (silent otherwise).
 */
export function copyButton(text: string, size = 14, label = 'Copy command'): HTMLButtonElement {
  let timer: ReturnType<typeof setTimeout>;
  const btn = h('button', {
    className: 'iconbtn copybtn',
    title: label,
    ariaLabel: label,
  }) as HTMLButtonElement;
  const paint = (copied: boolean) => {
    btn.replaceChildren(icon(copied ? 'check' : 'copy', size));
    btn.classList.toggle('copied', copied);
    btn.title = copied ? 'Copied' : label;
  };
  paint(false);
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast('Copy failed', 'err');
      return;
    }
    paint(true);
    btn.dispatchEvent(new CustomEvent('copied', { bubbles: true }));
    clearTimeout(timer);
    timer = setTimeout(() => paint(false), COPY_ACK_MS);
  });
  return btn;
}

export async function copyText(text: string, message = 'Copied'): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    toast('Copy failed', 'err');
    return false;
  }
  toast(message);
  return true;
}

/** Render prose with `backtick` spans as inline code. Nothing more, on purpose. */
export function renderInline(text: string): (Node | string)[] {
  return text
    .split(/`([^`\n]+)`/g)
    .map((seg, i) => (i % 2 === 1 ? h('code', { className: 'inlinecode' }, seg) : seg));
}

/** Remove tldr-style {{placeholder}} braces so copied commands paste clean. */
export function stripPlaceholders(cmd: string): string {
  return cmd.replace(/\{\{([^}]*)\}\}/g, '$1');
}

/** Commands that deserve a beat of hesitation before pasting. */
const DANGER_RE =
  /(^|[\s;|&])(sudo|dd|mkfs\.?\w*|shred)\b|rm\s+-[a-z]*[rf]|iptables\s+-F|chmod\s+-R\s+777|>\s*\/dev\/sd|:\(\)\s*\{/;

export function isDangerCommand(cmd: string): boolean {
  return DANGER_RE.test(cmd);
}

const SHELL_OPS = /^(\||\|\||&&|;|>|>>|<|2>)$/;

/**
 * Terminal-tinted command rendering: command name, flags, {{placeholders}},
 * and shell operators each get a subtle color. A heuristic, not a lexer.
 */
export function renderCommand(cmd: string): (Node | string)[] {
  const out: (Node | string)[] = [];
  cmd.split('\n').forEach((line, lineIdx) => {
    if (lineIdx > 0) out.push('\n');
    let expectCmd = true;
    for (const part of line.split(/(\s+|\{\{[^}]*\}\})/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) {
        out.push(part);
      } else if (/^\{\{.*\}\}$/.test(part)) {
        out.push(h('span', { className: 'ph', title: 'placeholder: replace with your value' }, part.slice(2, -2)));
        expectCmd = false;
      } else if (SHELL_OPS.test(part)) {
        out.push(h('span', { className: 'tok-op' }, part));
        expectCmd = true;
      } else if (part.startsWith('-') && part.length > 1) {
        out.push(h('span', { className: 'tok-flag' }, part));
        expectCmd = false;
      } else if (expectCmd) {
        out.push(h('span', { className: part === 'sudo' ? 'tok-sudo' : 'tok-cmd' }, part));
        expectCmd = part === 'sudo';
      } else {
        out.push(part);
      }
    }
  });
  return out;
}

export function timeAgo(ts: number): string {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.round(hr / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(ts).toLocaleDateString();
}
