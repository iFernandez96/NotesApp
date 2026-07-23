import { describe, expect, it } from 'vitest';
import { parseTldr } from './tldr';

const PAGE = `# nmap

> Network exploration tool and security scanner.
> Some arguments need root.
> See also: \`masscan\`.
> More information: <https://nmap.org/book/man.html>.

- Scan the top 1000 ports of a remote host:

\`nmap {{ip_or_hostname}}\`

- Scan with TCP SYN:

\`sudo nmap -sS {{ip}}\`
`;

describe('parseTldr', () => {
  it('extracts definition, more-info url, and entries', () => {
    const page = parseTldr(PAGE);
    expect(page.definition).toBe('Network exploration tool and security scanner. Some arguments need root.');
    expect(page.moreInfo).toBe('https://nmap.org/book/man.html');
    expect(page.entries).toEqual([
      { title: 'Scan the top 1000 ports of a remote host', body: '', example: 'nmap {{ip_or_hostname}}' },
      { title: 'Scan with TCP SYN', body: '', example: 'sudo nmap -sS {{ip}}' },
    ]);
  });

  it('handles junk gracefully', () => {
    expect(parseTldr('not a tldr page')).toEqual({ definition: '', moreInfo: undefined, entries: [] });
  });
});
