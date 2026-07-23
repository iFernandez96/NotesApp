/**
 * Parser for tldr-pages markdown (github.com/tldr-pages/tldr, CC-BY).
 * Pure logic; the fetch happens in the background worker.
 *
 * Page shape:
 *   # command
 *   > One-line description.
 *   > More information: <https://...>.
 *   - Do a thing:
 *   `command {{placeholder}}`
 */
import type { NewEntryInput } from './types';

export interface TldrPage {
  definition: string;
  moreInfo?: string;
  entries: NewEntryInput[];
}

export function parseTldr(md: string): TldrPage {
  const lines = md.split('\n');
  const descParts: string[] = [];
  let moreInfo: string | undefined;
  const entries: NewEntryInput[] = [];
  let pendingTitle: string | null = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('> ')) {
      const text = line.slice(2).trim();
      const info = text.match(/^More information:\s*<?([^\s>]+)>?\.?$/i);
      if (info) {
        moreInfo = info[1];
      } else if (!/^See also:/i.test(text)) {
        descParts.push(text);
      }
    } else if (line.startsWith('- ')) {
      pendingTitle = line.slice(2).replace(/:$/, '').trim();
    } else if (line.startsWith('`') && line.endsWith('`') && pendingTitle) {
      entries.push({ title: pendingTitle, body: '', example: line.slice(1, -1) });
      pendingTitle = null;
    }
  }

  return { definition: descParts.join(' '), moreInfo, entries };
}
