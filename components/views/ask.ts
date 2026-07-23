import { copyButton, h, icon, inField, toast, viewKeys } from '@/components/dom';
import type { Store } from '@/components/store';

/**
 * Minimal renderer for AI answers: ``` fences become copyable code blocks,
 * `inline code` gets mono styling. No full markdown, on purpose.
 */
function renderAnswer(text: string): HTMLElement {
  const box = h('div', { className: 'answerbox' });
  const segments = text.split('```');
  segments.forEach((seg, i) => {
    if (i % 2 === 0) {
      // prose: only inline-code spans
      if (!seg.trim()) return;
      const parts = seg.replace(/^\n+|\n+$/g, '').split(/`([^`\n]+)`/g);
      box.append(
        h(
          'div',
          { className: 'prose' },
          ...parts.map((p, j) => (j % 2 === 1 ? h('code', { className: 'inlinecode' }, p) : p)),
        ),
      );
    } else {
      // fenced block: drop the language line if present
      const code = seg.replace(/^[a-z0-9+-]*\n/i, '').replace(/\n+$/, '');
      if (!code) return;
      box.append(
        h('div', { className: 'codeblock' }, h('pre', {}, code), copyButton(code, 14, 'Copy code')),
      );
    }
  });
  return box;
}

/** Freeform AI question box with save-as-note. */
export function renderAsk(root: HTMLElement, store: Store): void {
  const question = h('textarea', {
    rows: 3,
    ariaLabel: 'Ask a question',
    placeholder: 'Ask anything: "what does nmap -sV actually send?", "difference between su and sudo -i"…',
  }) as HTMLTextAreaElement;

  const output = h('div', {});
  // A separate status line so the previous answer survives a wait or an error
  const status = h('div', {});
  const askBtn = h(
    'button',
    { className: 'btn primary', onclick: () => void ask() },
    icon('spark', 14),
    'Ask',
  ) as HTMLButtonElement;

  let asking = false;
  const ask = async () => {
    if (asking) return; // real in-flight guard (pointer-events alone misses keyboard)
    const q = question.value.trim();
    if (!q) return;
    asking = true;
    askBtn.classList.add('busy');
    // On-brand waiting line; the previous answer in `output` stays readable
    status.replaceChildren(
      h('div', { className: 'answerbox' }, h('span', { className: 'mono' }, '$ ask '), h('span', { className: 'cursor' }, '▌')),
    );
    try {
      const answer = await store.aiAsk(q);
      status.replaceChildren();
      const saveBtn = h('button', { className: 'btn' }, 'Save as note') as HTMLButtonElement;
      saveBtn.onclick = async () => {
        saveBtn.disabled = true;
        try {
          await store.createNote({
            term: q.length > 60 ? `${q.slice(0, 57)}…` : q,
            definition: answer,
            tags: [],
          });
        } catch (err) {
          saveBtn.disabled = false; // let the user retry
          toast(err instanceof Error ? err.message : 'Could not save note', 'err');
          return;
        }
        saveBtn.textContent = 'Saved ✓';
        toast('Saved as note');
      };
      output.replaceChildren(renderAnswer(answer), h('div', { className: 'btnrow' }, saveBtn));
    } catch (err) {
      // Preserve whatever answer was already shown; report the error separately
      status.replaceChildren(
        h('div', { className: 'answerbox' }, h('span', { className: 'mono exit-err' }, `$ ask: ${err instanceof Error ? err.message : 'request failed'}`)),
      );
      toast(err instanceof Error ? err.message : 'AI request failed', 'err');
    } finally {
      asking = false;
      askBtn.classList.remove('busy');
    }
  };

  question.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void ask();
    }
  });

  const view = h(
    'div',
    // data-hold: a background note write must not wipe a composed question / answer
    { className: 'view', 'data-hold': '' },
    h('div', { className: 'seclabel' }, 'Ask'),
    h('div', { className: 'field' }, question, h('span', { className: 'hint' }, 'Enter to ask, Shift+Enter for a new line')),
    h('div', { className: 'btnrow', style: 'margin-top:0;' }, askBtn),
    status,
    output,
  );
  root.append(view);
  viewKeys(view, (e) => {
    if (e.key !== 'Escape') return;
    // First Esc leaves the textarea (protecting a composed question); second exits
    if (inField(e)) (e.target as HTMLElement).blur();
    else store.go({ view: 'list' });
  });
  question.focus();
}
