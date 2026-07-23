import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

// Wires up WXT's own `browser` API mock so modules that touch
// wxt/utils/storage (e.g. lib/log.ts, lib/storage.ts) can be imported in
// tests without throwing outside a real extension context.
export default defineConfig({
  plugins: [WxtVitest()],
});
