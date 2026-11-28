/**
 * Permanent regression tests — FOLDER-TREE INTEGRITY.
 *
 * The pure domain rules both backends share (scripts/verify-battery.ts §C).
 */
import { describe, expect, it } from 'vitest';
import {
	DriveItemIndex,
	DriveRuleError,
	assertNoMoveCycles,
	assertWritableParent,
	collectSubtree,
	isDescendantOf,
	resolveRestoreParent,
	subtreeRoots
} from '$lib/domain/operations';
import type { DriveItem } from '$lib/types/drive';
import { MAX_ANCESTOR_DEPTH } from '$lib/config/constants';
import { file, folder } from './helpers';

/*
 * root/
 *   F/          (folder)
 *     S/        (folder)
 *       f0.txt  (file)
 *     g0.txt    (file)
 *   loose0.txt  (file)
 */
const items: DriveItem[] = [folder('F', null), folder('S', 'F'), file('f0', 'S'), file('g0', 'F'), file('loose0', null)];

function makeIndex(): DriveItemIndex {
	return new DriveItemIndex(items);
}

function expectRuleError(fn: () => void, code: string, message: string): void {
	try {
		fn();
	} catch (error) {
		expect(error).toBeInstanceOf(DriveRuleError);
		expect(error).toMatchObject({ code, message });
		return;
	}
	expect.unreachable(`expected DriveRuleError ${code}, but the call returned`);
}

describe('folder-tree: index lookups', () => {
	it('indexes parents and children', () => {
		const index = makeIndex();
		expect(index.get('F')?.id).toBe('F');
		expect(index.get('nope')).toBeNull();
		expect(index.childrenOf(null).map((i) => i.id).sort()).toEqual(['F', 'loose0']);
		expect(index.childIdsOf('F').slice().sort()).toEqual(['S', 'g0']);
	});
});

describe('folder-tree: subtree collection', () => {
	it('collectSubtree visits every descendant once with hand-computed depths', () => {
		const index = makeIndex();
		const subtree = collectSubtree(index, [index.get('F')!]);
		const depths = new Map(subtree.map((node) => [node.item.id, node.depth]));
		expect(subtree.length).toBe(4);
		expect([...depths.entries()].sort()).toEqual([
			['F', 0],
			['S', 1],
			['f0', 2],
			['g0', 1]
		]);
	});

	it('collectSubtree terminates on a malformed parent cycle', () => {
		const cyclic = new DriveItemIndex([folder('P', 'Q'), folder('Q', 'P')]);
		expect(collectSubtree(cyclic, [cyclic.get('P')!]).length).toBe(2);
	});
});

describe('folder-tree: descent checks', () => {
	it('isDescendantOf counts self and walks real ancestry only', () => {
		const index = makeIndex();
		expect(isDescendantOf(index, 'f0', 'F')).toBe(true);
		expect(isDescendantOf(index, 'F', 'F')).toBe(true); // self counts
		expect(isDescendantOf(index, 'loose0', 'F')).toBe(false);
		expect(isDescendantOf(index, 'missing', 'F')).toBe(false);
	});
});

describe('folder-tree: move-cycle rules', () => {
	it('moves into self or a descendant are refused with the documented codes', () => {
		const index = makeIndex();
		expectRuleError(
			() => assertNoMoveCycles(index, [index.get('F')!], 'F'),
			'move-into-self',
			'A folder cannot be moved into itself.'
		);
		expectRuleError(
			() => assertNoMoveCycles(index, [index.get('F')!], 'S'),
			'move-into-descendant',
			'A folder cannot be moved into one of its own subfolders.'
		);
		// Moving a file into its own current parent is not a cycle.
		expect(() => assertNoMoveCycles(index, [index.get('g0')!], 'F')).not.toThrow();
	});
});

describe('folder-tree: writable-parent rules', () => {
	it('missing, non-folder, and trashed destinations are refused', () => {
		const index = makeIndex();
		expectRuleError(
			() => assertWritableParent(index, 'missing'),
			'parent-missing',
			'The destination folder no longer exists.'
		);
		expectRuleError(() => assertWritableParent(index, 'g0'), 'parent-not-folder', 'Items can only be moved into a folder.');
		expectRuleError(
			() => assertWritableParent(new DriveItemIndex([folder('T', null, true)]), 'T'),
			'parent-trashed',
			'The destination folder is in the trash.'
		);
	});
});

describe('folder-tree: subtree root collapsing', () => {
	it('a parent and its child in the same set collapse to one root', () => {
		const index = makeIndex();
		expect(subtreeRoots([index.get('F')!, index.get('S')!, index.get('f0')!]).map((i) => i.id)).toEqual(['F']);
		expect(
			subtreeRoots([index.get('S')!, index.get('g0')!, index.get('loose0')!])
				.map((i) => i.id)
				.sort()
		).toEqual(['S', 'g0', 'loose0']);
		expect(
			subtreeRoots([
				index.get('F')!,
				index.get('S')!,
				index.get('f0')!,
				index.get('g0')!,
				index.get('loose0')!
			])
				.map((i) => i.id)
				.sort()
		).toEqual(['F', 'loose0']);
	});
});

describe('folder-tree: restore destinations (hand-computed)', () => {
	it('restores keep live parents and fall back to root when the lineage is trashed', () => {
		const index = makeIndex();
		// Parent restored together with the child: keep it.
		expect(resolveRestoreParent(index, index.get('f0')!, new Set(['S']))).toBe('S');
		// Parent stays trashed: fall back to root.
		expect(
			resolveRestoreParent(
				new DriveItemIndex([folder('S', 'F', true), file('f0', 'S')]),
				file('f0', 'S'),
				new Set(['f0'])
			)
		).toBeNull();
		// Live, reachable parent: keep it.
		expect(resolveRestoreParent(index, index.get('g0')!, new Set())).toBe('F');
		// Live parent under a trashed grandparent still falls to root (whole lineage).
		expect(
			resolveRestoreParent(
				new DriveItemIndex([folder('T', null, true), folder('F', 'T'), file('g0', 'F')]),
				file('g0', 'F'),
				new Set()
			)
		).toBeNull();
		// A root item restores to root.
		expect(resolveRestoreParent(index, index.get('F')!, new Set())).toBeNull();
	});

	it('a chain deeper than the walk budget keeps its original parent', () => {
		// Moving an item whose real location was never established would be worse.
		const deepChain: DriveItem[] = [];
		for (let level = 0; level < MAX_ANCESTOR_DEPTH + 6; level += 1) {
			deepChain.push(folder(`d${level}`, level === 0 ? null : `d${level - 1}`));
		}
		const deepIndex = new DriveItemIndex(deepChain);
		const deepest = deepIndex.get(`d${MAX_ANCESTOR_DEPTH + 5}`)!;
		expect(resolveRestoreParent(deepIndex, deepest, new Set())).toBe(deepest.parentFolderId);
	});
});
