/**
 * Shared fixtures for the permanent test suite.
 *
 * The tests drive the same `MockDriveRepository` the app uses in Demo Mode
 * plus the pure domain layer both backends are checked against. Expectations
 * are hand-computed from the documented contracts, not snapshotted from the
 * implementation (same discipline as scripts/verify-battery.ts).
 */
import { Timestamp } from 'firebase/firestore';
import { MockDriveRepository } from '$lib/services/mockDriveBackend';
import type { DriveRepositoryScope, DriveSubscription } from '$lib/services/driveRepository';
import type { DriveFile, DriveFolder, DriveItem } from '$lib/types/drive';

export const T0 = Timestamp.fromMillis(0);

export async function openRepo(): Promise<MockDriveRepository> {
	const repository = new MockDriveRepository();
	await repository.open();
	return repository;
}

/** First delivery of a scope's live listing. */
export function listFolder(
	repository: MockDriveRepository,
	folderId: string | null
): Promise<DriveItem[]> {
	return new Promise((resolve, reject) => {
		let done = false;
		let subscription: DriveSubscription | null = null;
		const finish = (items: readonly DriveItem[]): void => {
			if (done) return;
			done = true;
			queueMicrotask(() => subscription?.close());
			resolve([...items]);
		};
		subscription = repository.subscribeItems(
			{ kind: 'folder', folderId } satisfies DriveRepositoryScope,
			finish,
			reject
		);
	});
}

export function namesOf(items: readonly DriveItem[]): string[] {
	return items.map((item) => item.name).sort();
}

export function makeFile(name: string, bytes: number, type = 'application/octet-stream'): File {
	return new File([new Uint8Array(bytes)], name, { type });
}

export async function upload(
	repository: MockDriveRepository,
	name: string,
	bytes: number,
	parent: string | null
): Promise<DriveFile> {
	return repository.uploadFile(makeFile(name, bytes), parent);
}

/** Pure-tree fixtures (no repository) for the domain-rule tests. */
export function folder(id: string, parentFolderId: string | null, isTrashed = false): DriveFolder {
	return {
		id,
		name: id,
		normalizedName: id.toLowerCase(),
		ownerId: 'owner',
		parentFolderId,
		type: 'folder',
		color: null,
		isTrashed,
		trashedAt: isTrashed ? T0 : null,
		isStarred: false,
		createdAt: T0,
		updatedAt: T0
	};
}

export function file(id: string, parentFolderId: string | null, isTrashed = false): DriveFile {
	return {
		id,
		name: `${id}.txt`,
		normalizedName: `${id.toLowerCase()}.txt`,
		ownerId: 'owner',
		parentFolderId,
		type: 'file',
		mimeType: 'text/plain',
		sizeBytes: 10,
		storagePath: `users/owner/${id}/${id}.txt`,
		uploadStatus: 'committed',
		uploadSessionId: 'session',
		isTrashed,
		trashedAt: isTrashed ? T0 : null,
		isStarred: false,
		createdAt: T0,
		updatedAt: T0
	};
}
