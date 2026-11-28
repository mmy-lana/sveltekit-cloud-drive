/**
 * Permanent regression tests — NAME SECURITY.
 *
 * Path-traversal filenames, control characters, reserved device names, XSS
 * filenames-as-data, and the share-token id contract (scripts/verify-battery.ts §D).
 */
import { describe, expect, it } from 'vitest';
import {
	DEMO_USER_ID
} from '$lib/services/mockDriveBackend';
import {
	NAME_ERROR_MESSAGES,
	normalizeItemName,
	splitFileName,
	validateItemName
} from '$lib/domain/itemNames';
import { openRepo, upload } from './helpers';

describe('name security: validation refusals', () => {
	it('refuses empty, blank, and over-long names', () => {
		expect(validateItemName('')).toMatchObject({ valid: false, reason: 'empty' });
		expect(validateItemName('   ')).toMatchObject({ valid: false, reason: 'only-spaces' });
		expect(validateItemName('x'.repeat(256))).toMatchObject({ valid: false, reason: 'too-long' });
		expect(validateItemName('x'.repeat(255)).valid).toBe(true);
	});

	it('refuses every path-traversal spelling with path-separator', () => {
		const traversalNames = ['../secret', '..\\secret', 'a/b', 'a\\b', 'folder/', '/etc/passwd'];
		for (const name of traversalNames) {
			expect(validateItemName(name), name).toMatchObject({ valid: false, reason: 'path-separator' });
		}
		expect(NAME_ERROR_MESSAGES['path-separator']).toBe('Names cannot contain "/" or "\\".');
	});

	it('a percent-encoded traversal spelling is literal data, not a separator', () => {
		// It contains no separator *byte*: every OS stores such names happily and
		// it cannot step out of its path segment. Refusing it would be a false positive.
		expect(validateItemName('..%2f..%2fetc').valid).toBe(true);
	});

	it('refuses control characters, trailing periods, and reserved device names', () => {
		expect(validateItemName('a\u0000b')).toMatchObject({ valid: false, reason: 'control-characters' }); // NUL
		expect(validateItemName('a\u007fb')).toMatchObject({ valid: false, reason: 'control-characters' }); // DEL
		expect(validateItemName('name.')).toMatchObject({ valid: false, reason: 'trailing-period' });
		expect(validateItemName('con')).toMatchObject({ valid: false, reason: 'reserved' });
		expect(validateItemName('CON.txt')).toMatchObject({ valid: false, reason: 'reserved' });
		// '.' and '..' hit the trailing-period check first — the refusal holds either way.
		expect(validateItemName('..')).toMatchObject({ valid: false, reason: 'trailing-period' });
		expect(validateItemName('.')).toMatchObject({ valid: false, reason: 'trailing-period' });
	});

	it('normalization is NFC + trim + casefold; splits keep stem and extension intact', () => {
		expect(normalizeItemName('e\u0301.txt')).toBe('é.txt');
		expect(splitFileName('archive.tar.gz')).toEqual({ stem: 'archive.tar', extension: '.gz' });
		expect(splitFileName('.gitignore')).toEqual({ stem: '.gitignore', extension: '' });
	});
});

describe('name security: XSS filenames are data', () => {
	const xssName = '<IMG src=x onerror=alert(1)>.PNG';

	it('an XSS filename is a valid literal name that round-trips byte-for-byte', () => {
		expect(validateItemName(xssName).valid).toBe(true);
		expect(validateItemName(xssName)).toEqual({
			valid: true,
			name: xssName,
			normalized: '<img src=x onerror=alert(1)>.png'
		});
	});

	it('the repository stores the XSS name verbatim with a traversal-free storagePath', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('SecurityBox', null);
			const stored = await upload(repository, xssName, 7, box.id);
			expect(stored.name).toBe(xssName);
			expect(stored.normalizedName).toBe('<img src=x onerror=alert(1)>.png');
			expect(stored.storagePath).toBe(`users/${DEMO_USER_ID}/${stored.id}/${xssName}`);
			expect(stored.storagePath.split('/').includes('..')).toBe(false);
		} finally {
			repository.destroy();
		}
	});
});

describe('name security: repository write surfaces refuse traversal', () => {
	it('createFolder, renameItem, and updateFolder all refuse separator names', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('SecurityBox', null);
			await expect(repository.createFolder('../escape', box.id)).rejects.toThrow('That folder name cannot be used.');
			await expect(repository.createFolder('a/b', box.id)).rejects.toThrow('That folder name cannot be used.');
			const victim = await repository.createFolder('victim', box.id);
			await expect(repository.renameItem(victim.id, '..\\x')).rejects.toThrow('That name cannot be used.');
			await expect(repository.updateFolder(victim.id, { name: 'x/y' })).rejects.toThrow('That name cannot be used.');
		} finally {
			repository.destroy();
		}
	});

	it('a hostile upload name lands as Untitled, confined to its own id segment', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('SecurityBox', null);
			const evil = await upload(repository, '../../etc/passwd', 7, box.id);
			expect(evil.name).toBe('Untitled');
			expect(evil.storagePath).toBe(`users/${DEMO_USER_ID}/${evil.id}/Untitled`);
		} finally {
			repository.destroy();
		}
	});
});

describe('name security: share-token id contract', () => {
	it('every routeable id is a 20-char draw from the 64-symbol alphabet, all distinct', async () => {
		const repository = await openRepo();
		try {
			// The /folder/[id] route accepts exactly /^[A-Za-z0-9_-]{20}$/ (120 bits of
			// entropy per id). 400 draws = 8 000 symbols: with uniform draws every one
			// of the 64 symbols is seen with overwhelming probability.
			const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
			const ids: string[] = [];
			for (let draw = 0; draw < 400; draw += 1) {
				const created = await repository.createFolder(`token-${draw}`, null);
				ids.push(created.id);
			}
			const routeShape = /^[A-Za-z0-9_-]{20}$/;
			expect(ids.every((id) => routeShape.test(id))).toBe(true);
			expect(new Set(ids).size).toBe(400);
			const seen = new Set(ids.join(''));
			expect(seen.size).toBe(alphabet.length); // whole alphabet covered
			expect([...seen].every((ch) => alphabet.includes(ch))).toBe(true);

			const uploaded = await upload(repository, 'session.bin', 7, null);
			expect(routeShape.test(uploaded.uploadSessionId)).toBe(true);
		} finally {
			repository.destroy();
		}
	});

	it('download URLs are tracked object URLs that tolerate double release', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('SecurityBox', null);
			const stored = await upload(repository, 'doc.bin', 7, box.id);
			const url = await repository.getDownloadURL(stored);
			expect(url.startsWith('blob:')).toBe(true);
			repository.releaseObjectUrl(url);
			expect(() => repository.releaseObjectUrl(url)).not.toThrow();
		} finally {
			repository.destroy();
		}
	});
});
