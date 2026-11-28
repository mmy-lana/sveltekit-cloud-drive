/**
 * Permanent regression tests — FILE-OPS MATH (first priority per QA-001).
 *
 * Upload / rename / move / trash / restore / delete accounting through the
 * real `MockDriveRepository` the Demo Mode uses. Every number is
 * hand-computed from the documented contracts (see scripts/verify-battery.ts
 * for the exhaustive battery this suite is distilled from).
 */
import { describe, expect, it } from 'vitest';
import {
	DEMO_QUOTA_TOTAL_BYTES,
	DEMO_USER_ID
} from '$lib/services/mockDriveBackend';
import { DriveQuotaError, isDriveQuotaError } from '$lib/services/driveRepository';
import {
	SEED_README_BODY,
	SEED_README_NAME,
	SEED_IMAGE_NAME,
	SEED_FOLDER_NAME
} from '$lib/services/demoSeed';
import { listFolder, namesOf, openRepo, upload } from './helpers';

describe('file-ops math: seed shape and quota conservation', () => {
	it('seed root holds exactly the welcome folder and the quota ledger matches the stored bytes', async () => {
		const repository = await openRepo();
		try {
			const root = await listFolder(repository, null);
			expect(namesOf(root)).toEqual([SEED_FOLDER_NAME]);

			const welcome = root[0];
			const inside = await listFolder(repository, welcome.id);
			const readme = inside.find((item) => item.name === SEED_README_NAME);
			const image = inside.find((item) => item.name === SEED_IMAGE_NAME);

			const expectedReadmeBytes = new TextEncoder().encode(SEED_README_BODY).length;
			expect(readme).toBeDefined();
			expect(readme!.type).toBe('file');
			expect(readme!.type === 'file' && readme!.sizeBytes).toBe(expectedReadmeBytes);
			expect(image).toBeDefined();
			expect(image!.type).toBe('file');
			// The seeded PNG payload is a plausible 1–3 KB image.
			expect(image!.type === 'file' && image!.sizeBytes > 1000 && image!.sizeBytes < 3000).toBe(true);

			const user = await repository.getCurrentUser();
			const listedBytes = inside.reduce(
				(sum, item) => sum + (item.type === 'file' ? item.sizeBytes : 0),
				0
			);
			expect(user.quota.usedBytes).toBe(listedBytes);
			expect(user.quota.totalBytes).toBe(DEMO_QUOTA_TOTAL_BYTES); // 1 GiB
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: create-collision ladder', () => {
	it('collisions walk the suffix ladder past existing entries, case-insensitively', async () => {
		const repository = await openRepo();
		try {
			const ladder = await repository.createFolder('Ladder', null);
			await repository.createFolder('Quarterly report', ladder.id);
			await repository.createFolder('Quarterly report', ladder.id);
			await repository.createFolder('Quarterly report', ladder.id);
			await repository.createFolder('QUARTERLY REPORT', ladder.id);

			const listing = await listFolder(repository, ladder.id);
			expect(
				namesOf(listing).filter((n) => !n.startsWith('QUARTERLY'))
			).toEqual(['Quarterly report', 'Quarterly report (1)', 'Quarterly report (2)']);
			// 'QUARTERLY REPORT' collides case-insensitively with all three, so the
			// suffix ladder has to walk past ' (1)' and ' (2)' before it finds ' (3)'.
			expect(namesOf(listing).find((n) => n.startsWith('QUARTERLY'))).toBe('QUARTERLY REPORT (3)');
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: rename rules', () => {
	it('rename collides with a suffix; renaming to the own normalized name is a no-op', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('RenameBox', null);
			const alpha = await repository.createFolder('alpha', box.id);
			await repository.createFolder('beta', box.id);

			const renamed = await repository.renameItem(alpha.id, 'beta');
			expect(renamed.name).toBe('beta (1)');

			const noop = await repository.renameItem(alpha.id, 'BETA (1)');
			expect(noop.name).toBe('beta (1)'); // original spelling kept

			const listing = await listFolder(repository, box.id);
			expect(namesOf(listing)).toEqual(['beta', 'beta (1)']);
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: move-collision math', () => {
	it('batch moves never hand out the same suffixed name twice', async () => {
		const repository = await openRepo();
		try {
			const moveA = await repository.createFolder('MoveA', null);
			const moveB = await repository.createFolder('MoveB', null);
			const moveC = await repository.createFolder('MoveC', null);

			// Case A: two identically named files arriving together into an EMPTY
			// folder do not suffix each other (operations.ts: takenSiblingNames docs).
			const a1 = await upload(repository, 'data.csv', 100, moveA.id);
			const b1 = await upload(repository, 'data.csv', 100, moveB.id);
			await repository.moveItems([a1.id, b1.id], moveC.id);
			expect(namesOf(await listFolder(repository, moveC.id))).toEqual(['data.csv', 'data.csv']);

			// Case B: the destination already holds data.csv, so BOTH participants
			// need a suffix — and the suffixes must be distinct.
			const a2 = await upload(repository, 'data.csv', 100, moveA.id);
			const b2 = await upload(repository, 'data.csv', 100, moveB.id);
			await repository.moveItems([a2.id, b2.id], moveC.id);
			const movedNames = await Promise.all(
				[a2.id, b2.id].map(async (id) => (await repository.getItem(id))?.name)
			);
			expect(movedNames).toEqual(['data (1).csv', 'data (2).csv']);
			expect(namesOf(await listFolder(repository, moveC.id))).toEqual([
				'data (1).csv',
				'data (2).csv',
				'data.csv',
				'data.csv'
			]);
		} finally {
			repository.destroy();
		}
	});

	it('moves are refused into descendants, files, missing folders, and trashed folders', async () => {
		const repository = await openRepo();
		try {
			const moveA = await repository.createFolder('MoveA', null);
			const moveB = await repository.createFolder('MoveB', null);
			const a1 = await upload(repository, 'data.csv', 100, moveA.id);
			const deep = await repository.createFolder('deep', moveA.id);

			await expect(repository.moveItems([moveA.id], deep.id)).rejects.toMatchObject({
				code: 'move-into-descendant',
				message: 'A folder cannot be moved into one of its own subfolders.'
			});
			await expect(repository.moveItems([moveA.id], a1.id)).rejects.toMatchObject({
				code: 'parent-not-folder',
				message: 'Items can only be moved into a folder.'
			});
			await expect(repository.moveItems([moveA.id], 'missing-folder-id')).rejects.toMatchObject({
				code: 'parent-missing',
				message: 'The destination folder no longer exists.'
			});
			await repository.trashItems([moveB.id]);
			await expect(repository.moveItems([moveA.id], moveB.id)).rejects.toMatchObject({
				code: 'parent-trashed',
				message: 'The destination folder is in the trash.'
			});
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: trash / restore / empty-trash subtree math', () => {
	it('trashing a folder trashes its whole subtree and orphan restores fall back to root', async () => {
		const repository = await openRepo();
		try {
			const trashBox = await repository.createFolder('TrashBox', null);
			const t = await repository.createFolder('T', trashBox.id);
			const s = await repository.createFolder('S', t.id);
			const f = await upload(repository, 'f.txt', 10, s.id);

			const trashed = await repository.trashItems([t.id]);
			expect(trashed.length).toBe(3); // T, S, f.txt
			expect(await repository.countTrashed()).toBe(3);

			// Orphan restore: f's parent S stays trashed, so f falls back to the root.
			await repository.restoreItems([f.id]);
			expect((await repository.getItem(f.id))?.parentFolderId).toBeNull();
			expect(await repository.countTrashed()).toBe(2);

			await repository.trashItems([f.id]);
			await repository.restoreItems([t.id]);
			expect((await repository.getItem(t.id))?.parentFolderId).toBe(trashBox.id);
			expect((await repository.getItem(s.id))?.parentFolderId).toBe(t.id);
			// f (moved to root) was NOT dragged back into T.
			expect((await repository.getItem(f.id))?.parentFolderId).toBeNull();
			expect(await repository.countTrashed()).toBe(1);
		} finally {
			repository.destroy();
		}
	});

	it('emptyTrash removes each subtree exactly once; permanentlyDelete is idempotent', async () => {
		const repository = await openRepo();
		try {
			const trashBox = await repository.createFolder('TrashBox', null);
			const t = await repository.createFolder('T', trashBox.id);
			const s = await repository.createFolder('S', t.id);
			await upload(repository, 'f.txt', 10, s.id);
			const loose = await upload(repository, 'loose.txt', 10, trashBox.id);

			await repository.trashItems([t.id]);
			await repository.trashItems([loose.id]);
			expect(await repository.countTrashed()).toBe(4); // T, S, f.txt, loose.txt

			const removed = await repository.emptyTrash();
			expect(new Set(removed).size).toBe(removed.length); // exactly once each
			expect(removed.length).toBe(4); // T + subtree (S, f.txt) + loose.txt
			expect(await repository.countTrashed()).toBe(0);
			expect(await repository.getItem(t.id)).toBeNull();

			const loose2 = await upload(repository, 'loose2.txt', 10, trashBox.id);
			await repository.trashItems([loose2.id]);
			expect(await repository.permanentlyDelete([loose2.id])).toHaveLength(1);
			expect(await repository.permanentlyDelete([loose2.id])).toEqual([]); // idempotent
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: quota ledger conservation', () => {
	it('every byte is accounted: commit moves reserved into used, trash holds bytes, permanent delete frees them', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('QuotaBox', null);
			const before = (await repository.getCurrentUser()).quota.usedBytes;

			await upload(repository, 'one.bin', 1000, box.id);
			await upload(repository, 'two.bin', 2000, box.id);
			await upload(repository, 'three.bin', 300, box.id);
			let user = await repository.getCurrentUser();
			expect(user.quota.usedBytes - before).toBe(3300);
			expect(user.quota.reservedBytes).toBe(0); // no lingering reservations

			// In-flight reservation: a 600 000-byte upload chunks 256 KB at a time and
			// yields to the event loop between chunks, so the reserved bucket must be
			// observable while it runs.
			const pending = upload(repository, 'six.bin', 600_000, box.id);
			let observedReserved = 0;
			for (let poll = 0; poll < 200 && observedReserved === 0; poll += 1) {
				await new Promise((resolve) => setTimeout(resolve, 2));
				observedReserved = (await repository.getCurrentUser()).quota.reservedBytes;
			}
			expect(observedReserved).toBe(600_000);
			await pending;
			user = await repository.getCurrentUser();
			expect(user.quota.usedBytes - before).toBe(603_300);
			expect(user.quota.reservedBytes).toBe(0);

			// Trashed files still hold their bytes; only permanent deletion frees them.
			const two = (await listFolder(repository, box.id)).find((item) => item.name === 'two.bin');
			expect(two).toBeDefined();
			await repository.trashItems([two!.id]);
			user = await repository.getCurrentUser();
			expect(user.quota.usedBytes - before).toBe(603_300);
			await repository.permanentlyDelete([two!.id]);
			user = await repository.getCurrentUser();
			expect(user.quota.usedBytes - before).toBe(601_300);
		} finally {
			repository.destroy();
		}
	});

	it('over-quota uploads are refused before staging and leave no phantom reservation', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('QuotaBox', null);
			const before = (await repository.getCurrentUser()).quota.usedBytes;
			await upload(repository, 'one.bin', 1000, box.id);

			const available = DEMO_QUOTA_TOTAL_BYTES - (await repository.getCurrentUser()).quota.usedBytes;
			const hugeFake = {
				name: 'huge.bin',
				size: available + 1,
				type: 'application/octet-stream',
				slice: () => new Blob([])
			} as unknown as File;

			let quotaError: unknown = null;
			try {
				await repository.uploadFile(hugeFake, box.id);
			} catch (error) {
				quotaError = error;
			}
			expect(quotaError).toBeInstanceOf(DriveQuotaError);
			expect(isDriveQuotaError(quotaError)).toBe(true);
			expect(quotaError instanceof Error ? quotaError.message : null).toBe(
				'There is not enough storage left to save this item.'
			);

			const user = await repository.getCurrentUser();
			expect(user.quota.usedBytes - before).toBe(1000);
			expect(user.quota.reservedBytes).toBe(0);
		} finally {
			repository.destroy();
		}
	});
});

describe('file-ops math: upload name fallback', () => {
	it('refused names upload under "Untitled" with a confined storagePath', async () => {
		const repository = await openRepo();
		try {
			const box = await repository.createFolder('FallbackBox', null);

			const first = await upload(repository, '..', 10, box.id);
			expect(first.name).toBe('Untitled');
			const second = await upload(repository, '..', 10, box.id);
			expect(second.name).toBe('Untitled (1)');
			expect(first.storagePath).toBe(`users/${DEMO_USER_ID}/${first.id}/Untitled`);
			expect(first.storagePath.includes('..')).toBe(false);
		} finally {
			repository.destroy();
		}
	});
});
