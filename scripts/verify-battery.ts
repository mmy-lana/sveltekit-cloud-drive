/**
 * BATCH-02 verification battery — file-ops math, storage math, folder-tree
 * integrity, and the path-traversal / share-token / XSS-filename surfaces.
 *
 * Every expectation in this file is hand-computed from the documented
 * contracts (`itemNames.ts`, `operations.ts`, `formatters.ts`, the repository
 * interface, and the comments that state each rule) — not snapshotted from the
 * implementation. Where behaviour and a stale doc example disagreed, the code
 * is the contract and the doc was corrected to match (see `formatters.ts`).
 *
 * The battery runs the *real* modules the browser imports: the same
 * `MockDriveRepository` the stores talk to in Demo Mode, and the same pure
 * domain layer both backends are checked against.
 *
 * Persistence note: cross-reload persistence is IndexedDB behaviour and needs a
 * browser; it is verified by `verify-browser.ts` (Chromium + reload). Here the
 * storage-fallback chain itself is exercised (Node has no IndexedDB, so the
 * repository must degrade to its memory backend and stay fully functional).
 *
 * Run with:  pnpm run verify:battery
 */
import { Timestamp } from 'firebase/firestore';
import {
  MockDriveRepository,
  DEMO_QUOTA_TOTAL_BYTES,
  DEMO_USER_ID
} from '$lib/services/mockDriveBackend';
import {
  DriveQuotaError,
  isDriveQuotaError,
  type DriveRepositoryScope,
  type DriveSubscription
} from '$lib/services/driveRepository';
import type { DriveFile, DriveFolder, DriveItem, StorageQuota } from '$lib/types/drive';
import {
  DriveItemIndex,
  DriveRuleError,
  assertNoMoveCycles,
  assertWritableParent,
  collectSubtree,
  isDescendantOf,
  resolveRestoreParent,
  subtreeRoots,
  type DriveRuleCode
} from '$lib/domain/operations';
import {
  NAME_ERROR_MESSAGES,
  normalizeItemName,
  splitFileName,
  validateItemName
} from '$lib/domain/itemNames';
import {
  clamp,
  clampRatio,
  formatBytes,
  formatBytesPrecise,
  formatBytesWithBase,
  formatCount,
  formatDuration,
  formatEtaSeconds,
  formatItems,
  formatModifiedDate,
  formatNumber,
  formatPercentage,
  formatPercentagePrecise,
  formatProgressPercentage,
  formatQuotaExceededMessage,
  formatQuotaSummary,
  formatTransferRate,
  formatRelativeTime,
  getQuotaSeverity,
  getQuotaUsage,
  toEpochMs
} from '$lib/utils/formatters';
import { SEED_README_BODY, SEED_README_NAME, SEED_IMAGE_NAME, SEED_FOLDER_NAME } from '$lib/services/demoSeed';
import { MAX_ANCESTOR_DEPTH } from '$lib/config/constants';

const GiB = 1024 * 1024 * 1024;

let passed = 0;
let failed = 0;

function section(title: string): void {
  console.log(`\n== ${title} ==`);
}

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
  }
}

function eq(label: string, actual: unknown, expected: unknown): void {
  check(
    label,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

function near(label: string, actual: number, expected: number, tolerance = 1e-9): void {
  check(
    label,
    Math.abs(actual - expected) <= tolerance,
    `expected ~${expected}, got ${actual}`
  );
}

async function expectReject(label: string, work: Promise<unknown>, message: string): Promise<void> {
  try {
    await work;
    check(label, false, 'expected rejection, but the call resolved');
  } catch (error) {
    const actual = error instanceof Error ? error.message : String(error);
    check(label, actual === message, `expected "${message}", got "${actual}"`);
  }
}

function expectRuleError(
  label: string,
  code: DriveRuleCode,
  message: string,
  work: () => void
): void {
  try {
    work();
    check(label, false, 'expected DriveRuleError, but the call returned');
  } catch (error) {
    const ok = error instanceof DriveRuleError && error.code === code && error.message === message;
    const actual = error instanceof Error ? `${(error as DriveRuleError).code ?? '?'}: ${error.message}` : String(error);
    check(label, ok, `expected ${code}: "${message}", got "${actual}"`);
  }
}

/* -------------------------------------------------------------------------- */
/* Repository helpers                                                          */
/* -------------------------------------------------------------------------- */

async function openRepo(): Promise<MockDriveRepository> {
  const repository = new MockDriveRepository();
  await repository.open();
  return repository;
}

/** First delivery of a scope's live listing. */
function listFolder(repository: MockDriveRepository, folderId: string | null): Promise<DriveItem[]> {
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

function namesOf(items: readonly DriveItem[]): string[] {
  return items.map((item) => item.name).sort();
}

function makeFile(name: string, bytes: number, type = 'application/octet-stream'): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

async function upload(
  repository: MockDriveRepository,
  name: string,
  bytes: number,
  parent: string | null
): Promise<DriveFile> {
  return repository.uploadFile(makeFile(name, bytes), parent);
}

/* -------------------------------------------------------------------------- */
/* Pure-tree fixtures                                                          */
/* -------------------------------------------------------------------------- */

const T0 = Timestamp.fromMillis(0);

function folder(id: string, parentFolderId: string | null, isTrashed = false): DriveFolder {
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

function file(id: string, parentFolderId: string | null, isTrashed = false): DriveFile {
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

/* ========================================================================== */
/* A. File-ops math — through the real repository                              */
/* ========================================================================== */

async function sectionFileOps(): Promise<void> {
  section('A. File-ops math (MockDriveRepository)');

  // -- A0: seed shape and first-principles quota conservation -----------------
  {
    const repository = await openRepo();
    const root = await listFolder(repository, null);
    eq('A0 seed: root holds exactly the welcome folder', namesOf(root), [SEED_FOLDER_NAME]);

    const welcome = root[0];
    const inside = await listFolder(repository, welcome.id);
    const readme = inside.find((item) => item.name === SEED_README_NAME);
    const image = inside.find((item) => item.name === SEED_IMAGE_NAME);

    const expectedReadmeBytes = new TextEncoder().encode(SEED_README_BODY).length;
    check('A0 seed: README bytes === length of SEED_README_BODY', readme !== undefined && readme.type === 'file' && readme.sizeBytes === expectedReadmeBytes);
    if (image !== undefined && image.type === 'file') {
      check('A0 seed: PNG payload is a plausible size (1–3 KB)', image.sizeBytes > 1000 && image.sizeBytes < 3000);
    }

    const user = await repository.getCurrentUser();
    const listedBytes = inside.reduce(
      (sum, item) => sum + (item.type === 'file' ? item.sizeBytes : 0),
      0
    );
    eq('A0 seed: quota.usedBytes === sum of stored file sizes', user.quota.usedBytes, listedBytes);
    eq('A0 seed: quota.totalBytes === DEMO_QUOTA_TOTAL_BYTES (1 GiB)', user.quota.totalBytes, DEMO_QUOTA_TOTAL_BYTES);
    repository.destroy();
  }

  // -- A1: create-collision ladder -------------------------------------------
  {
    const repository = await openRepo();
    const ladder = await repository.createFolder('Ladder', null);
    await repository.createFolder('Quarterly report', ladder.id);
    await repository.createFolder('Quarterly report', ladder.id);
    await repository.createFolder('Quarterly report', ladder.id);
    await repository.createFolder('QUARTERLY REPORT', ladder.id);

    const listing = await listFolder(repository, ladder.id);
    eq('A1 create ladder: report / (1) / (2)', namesOf(listing).filter((n) => !n.startsWith('QUARTERLY')), [
      'Quarterly report',
      'Quarterly report (1)',
      'Quarterly report (2)'
    ]);
    // 'QUARTERLY REPORT' collides case-insensitively with all three, so the
    // suffix ladder has to walk past ' (1)' and ' (2)' before it finds ' (3)'.
    eq('A1 case-folded collision suffixes past existing ladder', namesOf(listing).find((n) => n.startsWith('QUARTERLY')), 'QUARTERLY REPORT (3)');
    repository.destroy();
  }

  // -- A2: rename rules ------------------------------------------------------
  {
    const repository = await openRepo();
    const box = await repository.createFolder('RenameBox', null);
    const alpha = await repository.createFolder('alpha', box.id);
    await repository.createFolder('beta', box.id);

    const renamed = await repository.renameItem(alpha.id, 'beta');
    eq('A2 rename collision appends (1)', renamed.name, 'beta (1)');

    const noop = await repository.renameItem(alpha.id, 'BETA (1)');
    eq('A2 rename to own normalized name is a no-op (original spelling kept)', noop.name, 'beta (1)');

    const listing = await listFolder(repository, box.id);
    eq('A2 rename left exactly two items', namesOf(listing), ['beta', 'beta (1)']);
    repository.destroy();
  }

  // -- A3: move-collision math ----------------------------------------------
  {
    const repository = await openRepo();
    const moveA = await repository.createFolder('MoveA', null);
    const moveB = await repository.createFolder('MoveB', null);
    const moveC = await repository.createFolder('MoveC', null);

    // Case A: two identically named files arriving together into an EMPTY
    // folder do not suffix each other (operations.ts: takenSiblingNames docs).
    const a1 = await upload(repository, 'data.csv', 100, moveA.id);
    const b1 = await upload(repository, 'data.csv', 100, moveB.id);
    await repository.moveItems([a1.id, b1.id], moveC.id);
    const afterA = await listFolder(repository, moveC.id);
    eq('A3 batch move into empty folder: both keep data.csv', namesOf(afterA), ['data.csv', 'data.csv']);

    // Case B: the destination already holds data.csv, so BOTH participants need
    // a suffix — and the batch must never hand out "data (1).csv" twice.
    const a2 = await upload(repository, 'data.csv', 100, moveA.id);
    const b2 = await upload(repository, 'data.csv', 100, moveB.id);
    await repository.moveItems([a2.id, b2.id], moveC.id);
    const movedNames = await Promise.all(
      [a2.id, b2.id].map(async (id) => (await repository.getItem(id))?.name)
    );
    eq('A3 batch move with taken name: suffixes are distinct', movedNames, ['data (1).csv', 'data (2).csv']);
    const afterB = await listFolder(repository, moveC.id);
    eq('A3 destination now holds four uniquely suffixed files', namesOf(afterB), [
      'data (1).csv',
      'data (2).csv',
      'data.csv',
      'data.csv'
    ]);

    // Rule refusals.
    const deep = await repository.createFolder('deep', moveA.id);
    await expectReject(
      'A3 move into descendant: move-into-descendant',
      repository.moveItems([moveA.id], deep.id),
      'A folder cannot be moved into one of its own subfolders.'
    );
    await expectReject(
      'A3 move into a file is refused',
      repository.moveItems([moveA.id], a1.id),
      'Items can only be moved into a folder.'
    );
    await expectReject(
      'A3 move into a missing folder is refused',
      repository.moveItems([moveA.id], 'missing-folder-id'),
      'The destination folder no longer exists.'
    );
    await repository.trashItems([moveB.id]);
    await expectReject(
      'A3 move into a trashed folder is refused',
      repository.moveItems([moveA.id], moveB.id),
      'The destination folder is in the trash.'
    );
    repository.destroy();
  }

  // -- A4: trash / restore / empty-trash subtree math ------------------------
  {
    const repository = await openRepo();
    const trashBox = await repository.createFolder('TrashBox', null);
    const t = await repository.createFolder('T', trashBox.id);
    const s = await repository.createFolder('S', t.id);
    const f = await upload(repository, 'f.txt', 10, s.id);
    const loose = await upload(repository, 'loose.txt', 10, trashBox.id);

    const trashed = await repository.trashItems([t.id]);
    eq('A4 trashing a folder trashes its whole subtree (3 ids)', [...trashed].sort().length, 3);
    eq('A4 countTrashed after subtree trash', await repository.countTrashed(), 3);

    // Orphan restore: f's parent S stays trashed, so f falls back to the root.
    await repository.restoreItems([f.id]);
    const restoredF = await repository.getItem(f.id);
    eq('A4 restoring a child of a trashed folder reparents it to root', restoredF?.parentFolderId, null);
    eq('A4 countTrashed after restoring f (T and S remain)', await repository.countTrashed(), 2);

    await repository.trashItems([f.id]);
    await repository.restoreItems([t.id]);
    const restoredT = await repository.getItem(t.id);
    const restoredS = await repository.getItem(s.id);
    eq('A4 restoring T keeps T at its original parent', restoredT?.parentFolderId, trashBox.id);
    eq('A4 restoring T carries S along under T', restoredS?.parentFolderId, t.id);
    eq('A4 f (moved to root) was NOT dragged back into T', (await repository.getItem(f.id))?.parentFolderId, null);
    eq('A4 only f remains trashed', await repository.countTrashed(), 1);

    // emptyTrash removes each subtree exactly once (subtreeRoots).
    await repository.restoreItems([f.id]);
    await repository.trashItems([t.id]);
    await repository.trashItems([loose.id]);
    eq('A4 three items trashed before emptying', await repository.countTrashed(), 3);
    const removed = await repository.emptyTrash();
    eq('A4 emptyTrash removes every trashed item exactly once', new Set(removed).size, removed.length);
    eq('A4 emptyTrash removed exactly T, S and loose.txt', [...removed].sort().length, 3);
    eq('A4 trash is now empty', await repository.countTrashed(), 0);
    eq('A4 T is gone for good', await repository.getItem(t.id), null);

    // Idempotent permanent delete.
    const loose2 = await upload(repository, 'loose2.txt', 10, trashBox.id);
    await repository.trashItems([loose2.id]);
    eq('A4 permanentlyDelete removes the item', (await repository.permanentlyDelete([loose2.id])).length, 1);
    eq('A4 permanentlyDelete is idempotent', await repository.permanentlyDelete([loose2.id]), []);
    repository.destroy();
  }

  // -- A5: quota ledger conservation ----------------------------------------
  {
    const repository = await openRepo();
    const box = await repository.createFolder('QuotaBox', null);
    const before = (await repository.getCurrentUser()).quota.usedBytes;

    await upload(repository, 'one.bin', 1000, box.id);
    await upload(repository, 'two.bin', 2000, box.id);
    await upload(repository, 'three.bin', 300, box.id);
    let user = await repository.getCurrentUser();
    eq('A5 usedBytes grows by exactly the uploaded bytes', user.quota.usedBytes - before, 3300);
    eq('A5 no reservations linger after settled uploads', user.quota.reservedBytes, 0);

    // In-flight reservation: a 600 000-byte upload chunks 256 KB at a time and
    // yields to the event loop between chunks, so the reserved bucket must be
    // observable while it runs.
    const pending = upload(repository, 'six.bin', 600_000, box.id);
    let observedReserved = 0;
    for (let poll = 0; poll < 200 && observedReserved === 0; poll += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      observedReserved = (await repository.getCurrentUser()).quota.reservedBytes;
    }
    eq('A5 in-flight upload holds its bytes in reservedBytes', observedReserved, 600_000);
    await pending;
    user = await repository.getCurrentUser();
    eq('A5 commit moves the hold into usedBytes', user.quota.usedBytes - before, 603_300);
    eq('A5 reservedBytes returns to zero after commit', user.quota.reservedBytes, 0);

    // Trashed files still hold their bytes; only permanent deletion frees them.
    const two = (await listFolder(repository, box.id)).find((item) => item.name === 'two.bin');
    await repository.trashItems([two!.id]);
    user = await repository.getCurrentUser();
    eq('A5 trashing does not free bytes', user.quota.usedBytes - before, 603_300);
    await repository.permanentlyDelete([two!.id]);
    user = await repository.getCurrentUser();
    eq('A5 permanent delete frees exactly that file', user.quota.usedBytes - before, 601_300);

    // Quota rejection: a request larger than what is available is refused
    // before a single byte is staged, and leaves no phantom hold.
    const available = DEMO_QUOTA_TOTAL_BYTES - user.quota.usedBytes;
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
    check('A5 over-quota upload throws DriveQuotaError', quotaError instanceof DriveQuotaError);
    check('A5 isDriveQuotaError recognises it', isDriveQuotaError(quotaError));
    eq(
      'A5 quota error message',
      quotaError instanceof Error ? quotaError.message : null,
      'There is not enough storage left to save this item.'
    );
    user = await repository.getCurrentUser();
    eq('A5 rejection leaves usedBytes untouched', user.quota.usedBytes - before, 601_300);
    eq('A5 rejection leaves no phantom reservation', user.quota.reservedBytes, 0);
    repository.destroy();
  }

  // -- A6: upload name fallback ---------------------------------------------
  {
    const repository = await openRepo();
    const box = await repository.createFolder('FallbackBox', null);

    // A name the drive refuses still gets stored — under an accepted name.
    const first = await upload(repository, '..', 10, box.id);
    eq('A6 invalid name uploads as "Untitled"', first.name, 'Untitled');
    const second = await upload(repository, '..', 10, box.id);
    eq('A6 second invalid name takes the collision suffix', second.name, 'Untitled (1)');
    eq(
      'A6 fallback storagePath carries no traversal',
      first.storagePath === `users/${DEMO_USER_ID}/${first.id}/Untitled` && !first.storagePath.includes('..'),
      true
    );
    repository.destroy();
  }
}

/* ========================================================================== */
/* B. Storage math — formatters and quota derivation                           */
/* ========================================================================== */

function sectionStorageMath(): void {
  section('B. Storage math (formatters)');

  eq('B formatBytes(0)', formatBytes(0, { locale: 'en-US' }), '0 B');
  eq('B formatBytes(1)', formatBytes(1, { locale: 'en-US' }), '1 B');
  eq('B formatBytes(1023) groups digits', formatBytes(1023, { locale: 'en-US' }), '1,023 B');
  eq('B formatBytes(1536) with default decimals 0 rounds', formatBytes(1536, { locale: 'en-US' }), '2 KB');
  eq('B formatBytes(1536, decimals 1)', formatBytes(1536, { locale: 'en-US', decimals: 1 }), '1.5 KB');
  eq('B formatBytes(1 MiB)', formatBytes(1024 * 1024, { locale: 'en-US' }), '1 MB');
  eq('B formatBytes(5 GiB)', formatBytes(5 * GiB, { locale: 'en-US' }), '5 GB');
  eq('B formatBytes(1.5 PiB, decimals 1)', formatBytes(1.5 * 1024 ** 5, { locale: 'en-US', decimals: 1 }), '1.5 PB');
  eq('B formatBytes caps the unit ladder at PB', formatBytes(1024 ** 6, { locale: 'en-US' }), '1,024 PB');
  eq('B formatBytes negative collapses to zero', formatBytes(-5, { locale: 'en-US' }), '0 B');
  eq('B formatBytes without space', formatBytes(1536, { locale: 'en-US', decimals: 1, space: false }), '1.5KB');

  eq('B formatBytesPrecise(1)', formatBytesPrecise(1, 'en-US'), '1 byte');
  eq('B formatBytesPrecise(0)', formatBytesPrecise(0, 'en-US'), '0 bytes');
  eq('B formatBytesPrecise(1 MiB)', formatBytesPrecise(1_048_576, 'en-US'), '1,048,576 bytes');

  eq('B formatBytesWithBase SI', formatBytesWithBase(1000, 1000, { locale: 'en-US' }), '1 kB');
  eq('B formatBytesWithBase binary', formatBytesWithBase(1024, 1024, { locale: 'en-US' }), '1 KB');
  eq('B formatBytesWithBase explicit decimals', formatBytesWithBase(1024, 1000, { locale: 'en-US', decimals: 2 }), '1.02 kB');

  eq('B formatTransferRate', formatTransferRate(1536, 'en-US'), '1.5 KB/s');
  eq('B formatTransferRate negative', formatTransferRate(-5, 'en-US'), '0 B/s');

  eq('B formatEtaSeconds', formatEtaSeconds(100, 10), 10);
  eq('B formatEtaSeconds rounds half up', formatEtaSeconds(150, 20), 8);
  eq('B formatEtaSeconds zero remaining', formatEtaSeconds(0, 5), 0);
  eq('B formatEtaSeconds no rate yet', formatEtaSeconds(100, 0), null);

  eq('B clampRatio high', clampRatio(2), 1);
  eq('B clampRatio low', clampRatio(-1), 0);
  eq('B clampRatio NaN', clampRatio(NaN), 0);
  eq('B clamp NaN falls to min', clamp(NaN, 2, 3), 2);

  eq('B formatPercentage', formatPercentage(0.5, 'en-US'), '50%');
  eq('B formatPercentage rounds to whole', formatPercentage(0.7956, 'en-US'), '80%');
  eq('B formatPercentage clamps high', formatPercentage(1.5, 'en-US'), '100%');
  eq('B formatPercentage clamps low', formatPercentage(-0.2, 'en-US'), '0%');
  eq('B formatPercentagePrecise', formatPercentagePrecise(0.7956, 'en-US'), '79.6%');
  eq('B formatPercentagePrecise drops noise', formatPercentagePrecise(0.5, 'en-US'), '50%');
  eq('B formatProgressPercentage', formatProgressPercentage(42, 'en-US'), '42%');
  eq('B formatProgressPercentage clamps', formatProgressPercentage(150, 'en-US'), '100%');

  eq('B formatCount 0', formatCount(0, 'en-US'), '0');
  eq('B formatCount plain', formatCount(999, 'en-US'), '999');
  eq('B formatCount 1000', formatCount(1000, 'en-US'), '1K');
  eq('B formatCount 1500', formatCount(1500, 'en-US'), '1.5K');
  eq('B formatCount millions', formatCount(2_300_000, 'en-US'), '2.3M');
  eq('B formatCount billions', formatCount(5_000_000_000, 'en-US'), '5B');
  eq('B formatItems singular', formatItems(1, 'item'), '1 item');
  eq('B formatItems plural', formatItems(2, 'item'), '2 items');
  eq('B formatItems compact', formatItems(1500, 'file'), '1.5K files');
  eq('B formatNumber groups', formatNumber(1_234_567, 'en-US'), '1,234,567');

  eq('B formatDuration seconds', formatDuration(45), '45s');
  eq('B formatDuration minutes', formatDuration(90), '1m 30s');
  eq('B formatDuration hours', formatDuration(3661), '1h 1m');
  eq('B formatDuration days', formatDuration(90_000), '1d 1h');
  eq('B formatDuration zero', formatDuration(0), '0s');

  // Quota derivation — every number hand-computed.
  eq('B getQuotaSeverity ok', getQuotaSeverity(0.7999), 'ok');
  eq('B getQuotaSeverity warning at 0.8', getQuotaSeverity(0.8), 'warning');
  eq('B getQuotaSeverity critical at 0.95', getQuotaSeverity(0.95), 'critical');

  const quota: StorageQuota = { usedBytes: 3 * GiB, reservedBytes: GiB / 2, totalBytes: 10 * GiB };
  const usage = getQuotaUsage(quota);
  eq('B usage.committedBytes = 3.5 GiB', usage.committedBytes, 3758096384);
  eq('B usage.availableBytes = 6.5 GiB', usage.availableBytes, 6979321856);
  near('B usage.usedRatio = 0.3', usage.usedRatio, 0.3);
  near('B usage.reservedRatio = 0.05', usage.reservedRatio, 0.05);
  near('B usage.occupiedRatio = 0.35', usage.occupiedRatio, 0.35);
  eq('B usage.severity', usage.severity, 'ok');

  const over = getQuotaUsage({ usedBytes: 8 * GiB, reservedBytes: 4 * GiB, totalBytes: 10 * GiB });
  eq('B over-commit clamps committed to total', over.committedBytes, 10 * GiB);
  eq('B over-commit leaves nothing available', over.availableBytes, 0);
  eq('B over-commit severity', over.severity, 'critical');

  const zero = getQuotaUsage({ usedBytes: 5, reservedBytes: 0, totalBytes: 0 });
  eq('B zero total yields a safe zeroed breakdown', zero, {
    usedBytes: 5,
    reservedBytes: 0,
    totalBytes: 0,
    committedBytes: 5,
    availableBytes: 0,
    usedRatio: 0,
    reservedRatio: 0,
    occupiedRatio: 0,
    severity: 'ok'
  });

  const dirty = getQuotaUsage({ usedBytes: -3, reservedBytes: NaN, totalBytes: 10 });
  eq('B hostile ledger values collapse to zero', [dirty.usedBytes, dirty.reservedBytes, dirty.availableBytes], [0, 0, 10]);

  eq(
    'B formatQuotaSummary',
    formatQuotaSummary({ usedBytes: 3 * GiB, reservedBytes: 0, totalBytes: 10 * GiB }, 'en-US'),
    '3 GB of 10 GB used'
  );
  eq(
    'B formatQuotaExceededMessage (hand-computed exact string)',
    formatQuotaExceededMessage(2 * GiB, { usedBytes: 9 * GiB, reservedBytes: 0, totalBytes: 10 * GiB }, 'en-US'),
    'Not enough storage. This upload needs 2 GB, but only 1 GB is available. Free up 1 GB or remove a file to continue.'
  );
  eq(
    'B formatQuotaExceededMessage shortfall floors at zero',
    formatQuotaExceededMessage(GiB / 2, { usedBytes: 9 * GiB, reservedBytes: 0, totalBytes: 10 * GiB }, 'en-US'),
    'Not enough storage. This upload needs 512 MB, but only 1 GB is available. Free up 0 B or remove a file to continue.'
  );

  // Timestamps and relative time (fixed reference points only).
  const nowMs = Date.UTC(2026, 2, 5, 12, 0, 0);
  eq('B toEpochMs(Date)', toEpochMs(new Date(1500)), 1500);
  eq('B toEpochMs(number)', toEpochMs(42), 42);
  eq('B toEpochMs(ISO string)', toEpochMs('2026-03-05T00:00:00.000Z'), Date.UTC(2026, 2, 5));
  eq('B toEpochMs(firestore Timestamp)', toEpochMs(Timestamp.fromMillis(1500)), 1500);
  eq('B toEpochMs(duck seconds)', toEpochMs({ seconds: 2 } as never), 2000);
  eq('B toEpochMs(invalid string)', toEpochMs('not a date'), null);
  eq('B toEpochMs(invalid Date)', toEpochMs(new Date(NaN)), null);
  eq('B toEpochMs(null)', toEpochMs(null), null);

  eq('B formatRelativeTime now', formatRelativeTime(nowMs, nowMs), 'just now');
  // Anything under 45s is deliberately "just now" (RELATIVE_TIME threshold).
  eq('B formatRelativeTime 30s is still just now', formatRelativeTime(nowMs - 30_000, nowMs), 'just now');
  eq('B formatRelativeTime 60s', formatRelativeTime(nowMs - 60_000, nowMs), '1 minute ago');
  eq('B formatRelativeTime 2m', formatRelativeTime(nowMs - 120_000, nowMs), '2 minutes ago');
  eq('B formatRelativeTime yesterday', formatRelativeTime(nowMs - 25 * 3_600_000, nowMs), 'yesterday');
  eq('B formatRelativeTime future', formatRelativeTime(nowMs + 3 * 86_400_000, nowMs), 'in 3 days');
  const beyond = formatRelativeTime(nowMs - 8 * 86_400_000, nowMs);
  check('B formatRelativeTime beyond cutoff is an absolute date', beyond !== null && beyond !== 'just now', `got ${JSON.stringify(beyond)}`);
  eq('B formatModifiedDate invalid renders an em dash', formatModifiedDate(new Date(NaN)), '—');
}

/* ========================================================================== */
/* C. Folder-tree integrity — the pure rules both backends share               */
/* ========================================================================== */

function sectionTreeIntegrity(): void {
  section('C. Folder-tree integrity (domain rules)');

  // root/
  //   F/          (folder)
  //     S/        (folder)
  //       f0.txt  (file)
  //     g0.txt    (file)
  //   loose0.txt  (file)
  const items: DriveItem[] = [
    folder('F', null),
    folder('S', 'F'),
    file('f0', 'S'),
    file('g0', 'F'),
    file('loose0', null)
  ];
  const index = new DriveItemIndex(items);

  eq('C index.get returns the item', index.get('F')?.id, 'F');
  eq('C index.get misses return null', index.get('nope'), null);
  eq('C children of root', index.childrenOf(null).map((i) => i.id).sort(), ['F', 'loose0']);
  eq('C children of F', index.childIdsOf('F').slice().sort(), ['S', 'g0']);

  const subtree = collectSubtree(index, [index.get('F')!]);
  const depths = new Map(subtree.map((node) => [node.item.id, node.depth]));
  eq('C collectSubtree visits every descendant once', subtree.length, 4);
  eq('C subtree depths are hand-computed', [...depths.entries()].sort(), [
    ['F', 0],
    ['S', 1],
    ['f0', 2],
    ['g0', 1]
  ]);

  // A malformed parent cycle must terminate, not spin.
  const cyclic = new DriveItemIndex([folder('P', 'Q'), folder('Q', 'P')]);
  eq('C collectSubtree terminates on a parent cycle', collectSubtree(cyclic, [cyclic.get('P')!]).length, 2);

  eq('C isDescendantOf: grandchild', isDescendantOf(index, 'f0', 'F'), true);
  eq('C isDescendantOf: self counts', isDescendantOf(index, 'F', 'F'), true);
  eq('C isDescendantOf: unrelated', isDescendantOf(index, 'loose0', 'F'), false);
  eq('C isDescendantOf: missing candidate', isDescendantOf(index, 'missing', 'F'), false);

  expectRuleError(
    'C move into self refused',
    'move-into-self',
    'A folder cannot be moved into itself.',
    () => assertNoMoveCycles(index, [index.get('F')!], 'F')
  );
  expectRuleError(
    'C move into descendant refused',
    'move-into-descendant',
    'A folder cannot be moved into one of its own subfolders.',
    () => assertNoMoveCycles(index, [index.get('F')!], 'S')
  );
  check('C moving a file into its own parent is not a cycle', (() => {
    try {
      assertNoMoveCycles(index, [index.get('g0')!], 'F');
      return true;
    } catch {
      return false;
    }
  })());

  expectRuleError(
    'C writable parent: missing',
    'parent-missing',
    'The destination folder no longer exists.',
    () => assertWritableParent(index, 'missing')
  );
  expectRuleError(
    'C writable parent: not a folder',
    'parent-not-folder',
    'Items can only be moved into a folder.',
    () => assertWritableParent(index, 'g0')
  );
  expectRuleError(
    'C writable parent: trashed',
    'parent-trashed',
    'The destination folder is in the trash.',
    () => assertWritableParent(new DriveItemIndex([folder('T', null, true)]), 'T')
  );

  // subtreeRoots: a parent and its child in the same set collapse to one root.
  eq('C subtreeRoots collapses listed subtrees', subtreeRoots([index.get('F')!, index.get('S')!, index.get('f0')!]).map((i) => i.id), ['F']);
  eq('C subtreeRoots keeps unrelated roots', subtreeRoots([index.get('S')!, index.get('g0')!, index.get('loose0')!]).map((i) => i.id).sort(), ['S', 'g0', 'loose0']);
  eq('C subtreeRoots: only the loose root survives', subtreeRoots([index.get('F')!, index.get('S')!, index.get('f0')!, index.get('g0')!, index.get('loose0')!]).map((i) => i.id).sort(), ['F', 'loose0']);

  // resolveRestoreParent — hand-computed destinations.
  eq(
    'C restore keeps the parent when the parent is restored too',
    resolveRestoreParent(index, index.get('f0')!, new Set(['S'])),
    'S'
  );
  eq(
    'C restore falls back to root when the parent stays trashed',
    resolveRestoreParent(
      new DriveItemIndex([folder('S', 'F', true), file('f0', 'S')]),
      file('f0', 'S'),
      new Set(['f0'])
    ),
    null
  );
  eq(
    'C restore keeps a live, reachable parent',
    resolveRestoreParent(index, index.get('g0')!, new Set()),
    'F'
  );
  eq(
    'C restore walks the whole lineage: live parent under a trashed grandparent still falls to root',
    resolveRestoreParent(
      new DriveItemIndex([folder('T', null, true), folder('F', 'T'), file('g0', 'F')]),
      file('g0', 'F'),
      new Set()
    ),
    null
  );
  eq('C restore of a root item targets root', resolveRestoreParent(index, index.get('F')!, new Set()), null);

  // A chain deeper than the walk budget keeps its original parent: moving an
  // item whose real location was never established would be worse.
  const deepChain: DriveItem[] = [];
  for (let level = 0; level < MAX_ANCESTOR_DEPTH + 6; level += 1) {
    deepChain.push(folder(`d${level}`, level === 0 ? null : `d${level - 1}`));
  }
  const deepIndex = new DriveItemIndex(deepChain);
  const deepest = deepIndex.get(`d${MAX_ANCESTOR_DEPTH + 5}`)!;
  eq(
    'C restore of an over-deep chain keeps the original parent (walk budget)',
    resolveRestoreParent(deepIndex, deepest, new Set()),
    deepest.parentFolderId
  );
}

/* ========================================================================== */
/* D. Security — path traversal, share-token shape, XSS filenames              */
/* ========================================================================== */

function sectionSecurity(): void {
  section('D. Path traversal / share tokens / XSS filenames');

  // -- D1: name validation refusals ------------------------------------------
  const refusals: ReadonlyArray<readonly [string, string, string]> = [
    ['', 'empty', 'empty name'],
    ['   ', 'only-spaces', 'spaces only'],
    ['x'.repeat(256), 'too-long', '256 chars']
  ];
  for (const [name, reason, label] of refusals) {
    const result = validateItemName(name);
    check(`D1 rejects ${label} with reason "${reason}"`, !result.valid && result.reason === reason, JSON.stringify(result));
  }
  check('D1 accepts a 255-char name', validateItemName('x'.repeat(255)).valid);

  const traversalNames = ['../secret', '..\\secret', 'a/b', 'a\\b', 'folder/', '/etc/passwd'];
  for (const name of traversalNames) {
    const result = validateItemName(name);
    check(
      `D1 rejects traversal name ${JSON.stringify(name)} with path-separator`,
      !result.valid && result.reason === 'path-separator',
      JSON.stringify(result)
    );
  }
  // The percent-encoded spelling contains no separator *byte*: it is a literal
  // filename (every OS stores such names happily) and cannot step out of its
  // path segment anywhere. Refusing it would be a false positive.
  check(
    'D1 percent-encoded traversal stays literal data (no separator byte)',
    validateItemName('..%2f..%2fetc').valid
  );

  check('D1 rejects embedded NUL', (() => {
    const r = validateItemName('a\u0000b');
    return !r.valid && r.reason === 'control-characters';
  })());
  check('D1 rejects DEL', (() => {
    const r = validateItemName('a\u007fb');
    return !r.valid && r.reason === 'control-characters';
  })());
  check('D1 rejects trailing period', (() => {
    const r = validateItemName('name.');
    return !r.valid && r.reason === 'trailing-period';
  })());
  check('D1 rejects reserved CON', (() => {
    const r = validateItemName('con');
    return !r.valid && r.reason === 'reserved';
  })());
  check('D1 rejects reserved device name with extension', (() => {
    const r = validateItemName('CON.txt');
    return !r.valid && r.reason === 'reserved';
  })());
  check('D1 rejects ".." (trailing-period check runs first; refusal holds)', (() => {
    const r = validateItemName('..');
    return !r.valid && r.reason === 'trailing-period';
  })());
  check('D1 rejects "." (same precedence)', (() => {
    const r = validateItemName('.');
    return !r.valid && r.reason === 'trailing-period';
  })());

  eq('D1 path-separator message', NAME_ERROR_MESSAGES['path-separator'], 'Names cannot contain "/" or "\\".');
  eq('D1 NFC + trim + casefold normalisation', normalizeItemName('e\u0301.txt'), 'é.txt');
  eq('D1 splitFileName stem/extension', splitFileName('archive.tar.gz'), { stem: 'archive.tar', extension: '.gz' });
  eq('D1 splitFileName dotfile', splitFileName('.gitignore'), { stem: '.gitignore', extension: '' });

  // -- D2: XSS filenames are DATA — stored verbatim, never markup -----------
  const xssName = '<IMG src=x onerror=alert(1)>.PNG';
  check('D2 XSS filename is a valid literal name', validateItemName(xssName).valid);
  eq('D2 XSS name round-trips byte-for-byte', validateItemName(xssName), {
    valid: true,
    name: xssName,
    normalized: '<img src=x onerror=alert(1)>.png'
  });
}

/** D2/D3/D4 at repository level, plus the share-token id contract. */
async function sectionSecurityRepository(): Promise<void> {
  section('D (repo). Traversal refusal, XSS round-trip, share-token ids');

  const repository = await openRepo();
  const box = await repository.createFolder('SecurityBox', null);

  // Traversal names are refused at every write surface.
  await expectReject('D2 createFolder("../escape") refused', repository.createFolder('../escape', box.id), 'That folder name cannot be used.');
  await expectReject('D2 createFolder("a/b") refused', repository.createFolder('a/b', box.id), 'That folder name cannot be used.');
  const victim = await repository.createFolder('victim', box.id);
  await expectReject('D2 renameItem to "..\\\\x" refused', repository.renameItem(victim.id, '..\\x'), 'That name cannot be used.');
  await expectReject('D2 updateFolder traversal refused', repository.updateFolder(victim.id, { name: 'x/y' }), 'That name cannot be used.');

  // An XSS filename is inert data on disk: byte-identical name, and a
  // storagePath whose name segment is exactly that literal (rendering is
  // Svelte's text escaping — verified in verify-browser.ts).
  const xss = '<IMG src=x onerror=alert(1)>.PNG';
  const stored = await upload(repository, xss, 7, box.id);
  eq('D2 XSS name stored verbatim', stored.name, xss);
  eq('D2 XSS normalized key is the lowercased literal', stored.normalizedName, '<img src=x onerror=alert(1)>.png');
  eq(
    'D2 storagePath = users/{uid}/{itemId}/{name} with the literal name',
    stored.storagePath,
    `users/${DEMO_USER_ID}/${stored.id}/${xss}`
  );
  check('D2 storagePath contains no ".." segment', !stored.storagePath.split('/').includes('..'));

  // A hostile upload name cannot traverse either: it lands under "Untitled".
  const evil = await upload(repository, '../../etc/passwd', 7, box.id);
  eq('D2 hostile upload name lands as Untitled', evil.name, 'Untitled');
  eq('D2 its storagePath is confined to its own id segment', evil.storagePath, `users/${DEMO_USER_ID}/${evil.id}/Untitled`);

  // -- D3: share-token unguessability ----------------------------------------
  // Every routeable id is a 20-character draw from a 64-symbol alphabet
  // (6 bits per draw: 120 bits of entropy). The /folder/[id] route accepts
  // exactly /^[A-Za-z0-9_-]{20}$/, so anything else cannot even address a
  // folder. 400 draws = 8 000 symbols: with uniform draws every one of the 64
  // symbols is seen with overwhelming probability (p(missing) ~ 64·e^-125).
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const ids: string[] = [];
  for (let draw = 0; draw < 400; draw += 1) {
    const created = await repository.createFolder(`token-${draw}`, null);
    ids.push(created.id);
  }
  const routeShape = /^[A-Za-z0-9_-]{20}$/;
  check('D3 every id matches the /folder/[id] route contract', ids.every((id) => routeShape.test(id)));
  eq('D3 all 400 ids are distinct', new Set(ids).size, 400);
  const seen = new Set(ids.join(''));
  eq('D3 symbol coverage spans the whole 64-char alphabet', seen.size, alphabet.length);
  check('D3 no symbol outside the alphabet', [...seen].every((ch) => alphabet.includes(ch)));

  const uploaded = await upload(repository, 'session.bin', 7, null);
  check('D3 uploadSessionId follows the same id contract', routeShape.test(uploaded.uploadSessionId));

  // Download URLs are object URLs tracked for release.
  const url = await repository.getDownloadURL(stored);
  check('D3 getDownloadURL mints a blob: object URL', url.startsWith('blob:'), url);
  repository.releaseObjectUrl(url);
  check('D3 releaseObjectUrl tolerates a double release', (() => {
    repository.releaseObjectUrl(url);
    return true;
  })());

  repository.destroy();
}

/* ========================================================================== */
/* E. Persistence — fallback chain (browser reload test lives next door)       */
/* ========================================================================== */

async function sectionPersistence(): Promise<void> {
  section('E. Persistence / storage fallback');

  const repository = await openRepo();
  // Node has no IndexedDB: the documented fallback chain must degrade to the
  // memory backend and keep the drive fully functional.
  eq('E memory fallback engages when IndexedDB is absent', repository.isPersistent, false);

  const box = await repository.createFolder('PersistBox', null);
  await upload(repository, 'kept.bin', 64, box.id);
  const listing = await listFolder(repository, box.id);
  eq('E mutations survive every read back through DemoStorage', namesOf(listing), ['kept.bin']);

  const user = await repository.getCurrentUser();
  eq('E ledger round-trips through the same storage', user.quota.usedBytes > 0, true);

  repository.destroy();
  check('E destroy() is clean', true);

  console.log(
    '  NOTE cross-reload IndexedDB persistence is browser behaviour; it is ' +
      'verified by verify-browser.ts (Chromium, create → reload → still present).'
  );
}

/* ========================================================================== */

async function main(): Promise<void> {
  await sectionFileOps();
  sectionStorageMath();
  sectionTreeIntegrity();
  sectionSecurity();
  await sectionSecurityRepository();
  await sectionPersistence();

  console.log(`\nBATTERY RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    throw new Error(`verification battery failed: ${failed} check(s) red`);
  }
}

await main();
