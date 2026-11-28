import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Vitest runs the pure domain / storage-math layer in plain Node: no browser,
 * no SvelteKit runtime. `$lib` mirrors the SvelteKit alias so tests exercise
 * the same module graph the app imports.
 */
export default defineConfig({
	resolve: {
		alias: {
			$lib: fileURLToPath(new URL('./src/lib', import.meta.url))
		}
	},
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts']
	}
});
