import { h, icon, inField, toast, viewKeys } from '@/components/dom';
import type { Store } from '@/components/store';
import { allTags, findAppendTarget } from '@/lib/notes';
import type { NewEntryInput, Source } from '@/lib/types';
import { area, field, tagSuggestRow } from './note';

/** New-note form with append auto-detect, AI auto-fill, and tldr import. */
export function renderNew(
  root: HTMLElement,
  store: Store,
  initialTerm = '',
  initialDefinition = '',
  source?: Source,
): void {
  const term = field('Term', initialTerm, true);
  const definition = area('Definition', initialDefinition);
  const example = area('Example (optional)', '', true, 1);
  const tags = field('Tags (comma separated)', '', false);
  term.input.placeholder = 'nmap, ssh -L, inode…';
  // Grow the example field with pasted multi-line commands, like quickAdd/overlay
  example.input.addEventListener('input', () => {
    example.input.rows = Math.min(8, Math.max(1, example.input.value.split('\n').length));
  });
  // Entries staged by a tldr import, saved together with the note
  let seedEntries: NewEntryInput[] = [];
  const seedNote = h('div', { className: 'hint', style: 'display:none; margin-bottom:10px;' });

  const banner = h('div', { style: 'display:contents' });
  const checkAppend = () => {
    banner.replaceChildren();
    const target = findAppendTarget(store.state.notes, term.input.value);
    if (!target) return;
    banner.append(
      h(
        'div',
        { className: 'append-banner' },
        h('span', {}, 'You already have a ', h('span', { className: 'mono' }, target.term), ' note.'),
        h('span', { style: 'flex:1' }),
        h(
          'button',
          {
            className: 'btn',
            onclick: () => store.go({ view: 'note', id: target.id }),
          },
          'Add entry to it instead',
        ),
      ),
    );
  };
  term.input.addEventListener('input', checkAppend);
  checkAppend();

  const aiBtn = h(
    'button',
    {
      className: 'btn',
      title: 'Let AI draft the definition and example',
      onclick: async () => {
        const t = term.input.value.trim();
        if (!t) {
          toast('Type a term first', 'err');
          return;
        }
        aiBtn.classList.add('busy');
        try {
          const draft = await store.aiAutofill(t);
          definition.input.value = draft.definition;
          if (draft.example) example.input.value = draft.example;
          if (draft.tags.length && !tags.input.value) tags.input.value = draft.tags.join(', ');
        } catch (err) {
          toast(err instanceof Error ? err.message : 'AI request failed', 'err');
        } finally {
          aiBtn.classList.remove('busy');
        }
      },
    },
    icon('spark', 14),
    'Auto-fill',
  ) as HTMLButtonElement;

  const tldrBtn = h(
    'button',
    {
      className: 'btn',
      title: 'Seed this note from the community tldr page for the command',
      onclick: async () => {
        const t = term.input.value.trim();
        if (!t) {
          toast('Type a command first', 'err');
          return;
        }
        tldrBtn.classList.add('busy');
        try {
          const page = await store.tldrFetch(t);
          if (!definition.input.value.trim()) definition.input.value = page.definition;
          seedEntries = page.entries;
          seedNote.style.display = '';
          seedNote.textContent = `${seedEntries.length} examples from tldr-pages will be added as entries on save.`;
          if (page.moreInfo && !source) source = { url: page.moreInfo, title: `${t} manual` };
          toast(`tldr page found: ${seedEntries.length} examples`);
        } catch (err) {
          toast(err instanceof Error ? err.message : 'tldr fetch failed', 'err');
        } finally {
          tldrBtn.classList.remove('busy');
        }
      },
    },
    'tldr',
  ) as HTMLButtonElement;

  let saving = false;
  const save = async () => {
    if (saving) return; // no double-save from a fast second Ctrl+Enter
    if (!term.input.value.trim()) {
      toast('Term is required', 'err');
      return;
    }
    saving = true;
    try {
      // Keep the hold through the write; on failure the draft is preserved, on
      // success the cross-route navigation to the list renders past it.
      await store.createNote({
        term: term.input.value,
        definition: definition.input.value,
        example: example.input.value
          .split('\n')
          .map((l) => l.replace(/^[$#]\s*/, ''))
          .join('\n')
          .trim() || undefined,
        tags: tags.input.value.split(',').map((t) => t.trim()).filter(Boolean),
        source,
        entries: seedEntries.length > 0 ? seedEntries : undefined,
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save note', 'err');
      saving = false;
      return; // hold intact, draft preserved
    }
    toast('Note saved');
    store.go({ view: 'list' });
  };

  const view = h(
    'div',
    // data-hold: a background note write must not wipe the note being drafted
    { className: 'view', 'data-hold': '' },
    h(
      'div',
      { className: 'backrow', style: 'margin-bottom:10px; display:flex;' },
      h(
        'button',
        { className: 'btn ghost', onclick: () => store.go({ view: 'list' }) },
        icon('back', 14),
        'Cancel',
      ),
    ),
    h('div', { className: 'seclabel' }, 'New note'),
    term.el,
    banner,
    definition.el,
    example.el,
    tags.el,
    tagSuggestRow(allTags(store.state.notes), tags.input),
    seedNote,
    h(
      'div',
      { className: 'btnrow' },
      h('button', { className: 'btn primary', onclick: save }, 'Save note'),
      aiBtn,
      tldrBtn,
    ),
    h('p', { className: 'kbdhint' }, h('kbd', {}, 'Ctrl+Enter'), ' save · ', h('kbd', {}, 'Esc'), ' cancel'),
  );

  // Document-scoped so the second Esc still fires after the first blurs the field
  viewKeys(view, (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
    else if (e.key === 'Escape') {
      if (inField(e)) (e.target as HTMLElement).blur();
      else {
        view.removeAttribute('data-hold');
        store.go({ view: 'list' });
      }
    }
  });

  root.append(view);
  // Term already known (e.g. arrived from a failed search): start on the definition
  (initialTerm ? definition.input : term.input).focus();
}
