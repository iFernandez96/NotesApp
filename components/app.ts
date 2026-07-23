import { clear, h, icon } from '@/components/dom';
import { Store } from '@/components/store';
import type { Route, Surface } from '@/components/store';
import { renderAsk } from '@/components/views/ask';
import { renderList } from '@/components/views/list';
import { renderNew } from '@/components/views/new';
import { renderNote } from '@/components/views/note';
import { renderSettings } from '@/components/views/settings';
import { renderStudy } from '@/components/views/study';

/** Mount the shared app UI into #app on any surface. */
export async function mountApp(surface: Surface): Promise<void> {
  document.body.dataset.surface = surface;
  const root = document.getElementById('app')!;
  const store = new Store(surface);
  await store.init();

  // First run: the install handler opens app.html#welcome once
  if (surface === 'tab' && location.hash === '#welcome') {
    store.state.route = { view: 'welcome' };
    history.replaceState(null, '', location.pathname);
  }

  // Capture fallback: the overlay can't run on some pages, so the background
  // deep-links here with the selection and source intact.
  if (surface === 'tab' && location.hash.startsWith('#capture')) {
    const params = new URLSearchParams(location.hash.split('?')[1] ?? '');
    const sel = (params.get('sel') ?? '').trim();
    const url = params.get('url') ?? '';
    const short = sel.length > 0 && sel.length <= 48;
    store.state.route = {
      view: 'new',
      term: short ? sel : undefined,
      definition: short ? undefined : sel || undefined,
      source: url ? { url, title: params.get('title') ?? url } : undefined,
    };
    history.replaceState(null, '', location.pathname);
  }

  // Explicit topbar navigation. Clearing holds lets the user leave an active
  // same-route flashcard session / cheatsheet (both live on the 'study' route).
  // But clicking the tab you're already on must NOT wipe that view's own held
  // content (e.g. a composed Ask question), so only clear when actually changing
  // view, or when entering 'study' (which may hold a session/cheatsheet).
  const navTo = (route: Route) => {
    if (store.state.route.view !== route.view || route.view === 'study') {
      main.querySelectorAll('[data-hold]').forEach((el) => el.removeAttribute('data-hold'));
    }
    store.go(route);
  };

  const navBtn = (label: string, view: 'list' | 'study' | 'ask') =>
    h(
      'button',
      {
        onclick: () => navTo(view === 'list' ? { view: 'list' } : { view }),
        dataset: { nav: view },
      },
      label,
    );

  const topbar = h(
    'div',
    { className: 'topbar' },
    h(
      'button',
      { className: 'brand', onclick: () => navTo({ view: 'list' }), title: 'All notes' },
      h('span', { className: 'prompt' }, '❯'),
      'linux-notes',
    ),
    h('span', { className: 'spacer' }),
    h('nav', { className: 'nav' }, navBtn('notes', 'list'), navBtn('study', 'study'), navBtn('ask', 'ask')),
    h(
      'button',
      { className: 'iconbtn', title: 'Settings', ariaLabel: 'Settings', onclick: () => store.go({ view: 'settings' }) },
      icon('gear', 15),
    ),
    surface === 'popup'
      ? h(
          'button',
          {
            className: 'iconbtn',
            title: 'Open full app',
            ariaLabel: 'Open full app',
            onclick: () => {
              void browser.tabs.create({ url: browser.runtime.getURL('/app.html') });
              window.close();
            },
          },
          icon('expand', 15),
        )
      : null,
    surface === 'popup' ? await sidebarButton() : null,
  );

  const main = h('div', { className: 'main' });
  root.append(topbar, main);

  // "Hide on this site" removes the chat bubble entirely, leaving nothing
  // on-page to undo it — offer a one-click way back from the popup instead.
  if (surface === 'popup') {
    const banner = await chatUnhideBanner(store);
    if (banner) root.insertBefore(banner, main);
  }

  // Distinguishes navigation (reset scroll + land focus) from a data-driven
  // re-render of the same view (preserve scroll + focus, so logging entries in
  // a row doesn't jump to the top and lose the input).
  let prevRouteKey = '';
  const routeKeyOf = (r: typeof store.state.route) =>
    `${r.view}:${'id' in r ? r.id : ''}:${'tag' in r ? r.tag : ''}`;

  // A render suppressed by a [data-hold] is DEFERRED, not dropped: when the last
  // hold is removed, the pending render replays so nothing stays stale.
  let pendingRender = false;

  const render = () => {
    const route = store.state.route;
    const routeKey = routeKeyOf(route);
    const sameRoute = routeKey === prevRouteKey;
    // A dirty form / active session marks itself [data-hold]; a background data
    // change on the same route must not tear it down and lose in-progress input.
    if (sameRoute && main.querySelector('[data-hold]')) {
      pendingRender = true;
      return;
    }
    pendingRender = false;
    prevRouteKey = routeKey;
    const prevScroll = main.scrollTop;
    const hadFocusInMain = main.contains(document.activeElement);
    clear(main);
    for (const btn of topbar.querySelectorAll<HTMLElement>('[data-nav]')) {
      const nav = btn.dataset.nav;
      const active =
        (nav === 'list' && ['list', 'note', 'new'].includes(route.view)) ||
        (nav === 'study' && ['study', 'cards'].includes(route.view)) ||
        nav === route.view;
      // 'page' when active, absent otherwise (cleaner for AT than "false")
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    switch (route.view) {
      case 'list':
        renderList(main, store);
        break;
      case 'note':
        renderNote(main, store, route.id);
        break;
      case 'new':
        renderNew(main, store, route.term, route.definition, route.source);
        break;
      case 'study':
      case 'cards':
        renderStudy(main, store);
        break;
      case 'ask':
        renderAsk(main, store);
        break;
      case 'settings':
        renderSettings(main, store);
        break;
      case 'welcome':
        renderWelcome(main, store);
        break;
    }
    // A nested render (a view redirected mid-render, e.g. renderNote -> list on
    // a deleted note) already painted and set scroll/focus; skip the stale epilogue.
    if (routeKeyOf(store.state.route) !== routeKey) return;
    // A view that focused its own input (search/new/ask, or a re-render that
    // refocused, e.g. quickAdd) wins. Otherwise, only on real navigation, move
    // focus to the view container so the ring / screen reader lands sensibly.
    const view = main.querySelector<HTMLElement>('.view');
    const focusLost = !main.contains(document.activeElement) || document.activeElement === document.body;
    if (view && focusLost && (!sameRoute || hadFocusInMain)) {
      view.tabIndex = -1;
      view.focus({ preventScroll: true });
    }
    // Same-view re-render preserves the reading position; navigation resets it
    main.scrollTop = sameRoute ? prevScroll : 0;
    // Keep a refocused input (e.g. quickAdd after an append) on-screen, since
    // new content inserted above it can push it below the fold.
    if (sameRoute && main.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  };

  // Replay a deferred render once the blocking hold(s) clear.
  new MutationObserver(() => {
    if (pendingRender && !main.querySelector('[data-hold]')) render();
  }).observe(main, { subtree: true, attributes: true, attributeFilter: ['data-hold'] });

  store.subscribe(render);
  render();
}

/** One-time hello after install: the three things worth knowing. */
function renderWelcome(main: HTMLElement, store: import('@/components/store').Store): void {
  const row = (key: string, text: string) =>
    h(
      'div',
      { className: 'welcomerow' },
      h('span', { className: 'k' }, h('kbd', {}, key)),
      h('span', {}, text),
    );
  main.append(
    h(
      'div',
      { className: 'view welcome' },
      h('div', { className: 'empty', style: 'padding-bottom:20px;' },
        h('div', { className: 'art' }, '$ man everything'),
        h('p', { className: 'big' }, 'Linux Notes is ready.'),
      ),
      row('Alt+N', 'Capture from any page. Select text first and it pre-fills the note.'),
      row('/', 'Search everything you saved, from the toolbar popup or the full app.'),
      row('study', 'Every note and flag becomes a flashcard. The cheatsheet reads like a man page.'),
      h(
        'div',
        { className: 'btnrow', style: 'justify-content:center; margin-top:22px;' },
        h('button', { className: 'btn primary', onclick: () => store.go({ view: 'list' }) }, 'Got it'),
      ),
    ),
  );
}

/**
 * Popup-only: when the chat bubble is hidden on the active tab's site (either
 * the global toggle is off, or this host is in the per-site hidden list),
 * offer a one-click way to bring it back without a trip to Settings.
 */
async function chatUnhideBanner(store: Store): Promise<HTMLElement | null> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const host = tab?.url ? new URL(tab.url).hostname : null;
  if (!host) return null;
  const { chat } = store.state.settings;
  if (chat.enabled && !chat.hiddenHosts.includes(host)) return null;

  const banner = h(
    'div',
    { className: 'btnrow', style: 'padding:8px 12px; border-bottom:1px solid var(--border, #292d33);' },
    h('span', { className: 'hint' }, `Chat bubble hidden on ${host}`),
    h(
      'button',
      {
        className: 'btn ghost',
        onclick: async () => {
          await store.saveSettings({
            ...store.state.settings,
            chat: { ...chat, enabled: true, hiddenHosts: chat.hiddenHosts.filter((hh) => hh !== host) },
          });
          banner.remove();
        },
      },
      'Show it',
    ),
  );
  return banner;
}

/** Popup-only: open the docked sidebar (API differs per browser). */
async function sidebarButton(): Promise<HTMLElement | null> {
  const chromeSidePanel = (globalThis as any).chrome?.sidePanel;
  const firefoxSidebar = (browser as any).sidebarAction;
  if (!chromeSidePanel && !firefoxSidebar) return null;
  // Chrome's sidePanel.open() must run synchronously inside the click's
  // user-gesture window — resolve the windowId ahead of time.
  const windowId = chromeSidePanel ? (await browser.windows.getCurrent()).id : undefined;
  return h(
    'button',
    {
      className: 'iconbtn',
      title: 'Open sidebar',
      ariaLabel: 'Open sidebar',
      onclick: () => {
        const opened: Promise<void> = chromeSidePanel
          ? chromeSidePanel.open({ windowId })
          : firefoxSidebar.open();
        opened.then(
          () => window.close(),
          () => {
            // Sidebar unavailable; popup stays open
          },
        );
      },
    },
    icon('sidebar', 15),
  );
}
