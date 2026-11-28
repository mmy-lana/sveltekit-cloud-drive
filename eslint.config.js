import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';

export default tseslint.config(
	{
		ignores: ['node_modules/**', '.svelte-kit/**', 'build/**', '.pnpm-store/**', 'static/**']
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	...svelte.configs['flat/recommended'],
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				parser: tseslint.parser
			}
		}
	},
	{
		rules: {
			// --- lint baseline (BATCH-03 / QA-001) ---------------------------------
			// Redundant for a TypeScript project: `pnpm check` (tsc) already resolves
			// DOM/ECMAScript globals, while no-undef false-positives on DOM lib types
			// inside .svelte files. typescript-eslint recommends it off.
			'no-undef': 'off',
			// The verification scripts use intentional flag guards
			// (`let x = false; try { …; x = true } catch { x = false }`) where the
			// initializer is deliberately re-assigned before the read.
			'no-useless-assignment': 'off',
			// These three demand app refactors (resolve() navigation, SvelteMap/
			// SvelteSet, writable $derived) that are outside the hygiene scope of
			// QA-001; they are tracked for a future refactor batch instead.
			'svelte/no-navigation-without-resolve': 'off',
			'svelte/prefer-svelte-reactivity': 'off',
			'svelte/prefer-writable-derived': 'off',
			// The demo repository intentionally exercises defensive `as` casts
			// around host-provided values (File fakes, duck-typed timestamps).
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unused-vars': [
				'error',
				{ argsIgnorePattern: '^_', varsIgnorePattern: '^_' }
			]
		}
	}
);
