import { defineConfig } from 'wxt';

export default defineConfig({
  manifest: ({ browser }) => ({
    name: 'Linux Notes',
    description:
      'Capture Linux commands, flags, and definitions from any page. Search, organize, and study them.',
    permissions: ['storage', 'activeTab', 'contextMenus', 'alarms', 'nativeMessaging'],
    host_permissions: ['https://api.openai.com/*', 'https://raw.githubusercontent.com/*'],
    commands: {
      'capture-note': {
        suggested_key: { default: 'Alt+N' },
        description: 'Open the quick capture overlay',
      },
    },
    ...(browser === 'firefox'
      ? {
          browser_specific_settings: {
            gecko: { id: 'linux-notes@ifernandez96' },
          },
        }
      : {}),
  }),
});
