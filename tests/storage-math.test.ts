/**
 * Permanent regression tests — STORAGE MATH.
 *
 * Formatter / quota-derivation expectations are hand-computed (see
 * scripts/verify-battery.ts §B for the exhaustive set).
 */
import { describe, expect, it } from 'vitest';
import { Timestamp } from 'firebase/firestore';
import type { StorageQuota } from '$lib/types/drive';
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
	getQuotaSeverity,
	getQuotaUsage,
	toEpochMs
} from '$lib/utils/formatters';

const GiB = 1024 * 1024 * 1024;

describe('storage math: byte formatting', () => {
	it('formatBytes walks the unit ladder with correct rounding and clamps', () => {
		expect(formatBytes(0, { locale: 'en-US' })).toBe('0 B');
		expect(formatBytes(1, { locale: 'en-US' })).toBe('1 B');
		expect(formatBytes(1023, { locale: 'en-US' })).toBe('1,023 B');
		expect(formatBytes(1536, { locale: 'en-US' })).toBe('2 KB'); // default decimals 0 rounds
		expect(formatBytes(1536, { locale: 'en-US', decimals: 1 })).toBe('1.5 KB');
		expect(formatBytes(1024 * 1024, { locale: 'en-US' })).toBe('1 MB');
		expect(formatBytes(5 * GiB, { locale: 'en-US' })).toBe('5 GB');
		expect(formatBytes(1.5 * 1024 ** 5, { locale: 'en-US', decimals: 1 })).toBe('1.5 PB');
		expect(formatBytes(1024 ** 6, { locale: 'en-US' })).toBe('1,024 PB'); // ladder caps at PB
		expect(formatBytes(-5, { locale: 'en-US' })).toBe('0 B');
		expect(formatBytes(1536, { locale: 'en-US', decimals: 1, space: false })).toBe('1.5KB');
	});

	it('formatBytesPrecise and formatBytesWithBase spell out exact byte counts and bases', () => {
		expect(formatBytesPrecise(1, 'en-US')).toBe('1 byte');
		expect(formatBytesPrecise(0, 'en-US')).toBe('0 bytes');
		expect(formatBytesPrecise(1_048_576, 'en-US')).toBe('1,048,576 bytes');
		expect(formatBytesWithBase(1000, 1000, { locale: 'en-US' })).toBe('1 kB'); // SI
		expect(formatBytesWithBase(1024, 1024, { locale: 'en-US' })).toBe('1 KB'); // binary
		expect(formatBytesWithBase(1024, 1000, { locale: 'en-US', decimals: 2 })).toBe('1.02 kB');
	});

	it('transfer rate and ETA derive from the same ladder', () => {
		expect(formatTransferRate(1536, 'en-US')).toBe('1.5 KB/s');
		expect(formatTransferRate(-5, 'en-US')).toBe('0 B/s');
		expect(formatEtaSeconds(100, 10)).toBe(10);
		expect(formatEtaSeconds(150, 20)).toBe(8); // rounds half up
		expect(formatEtaSeconds(0, 5)).toBe(0);
		expect(formatEtaSeconds(100, 0)).toBeNull(); // no rate yet
	});
});

describe('storage math: ratios, counts, durations', () => {
	it('clamps fall to the safe bound on overflow and NaN', () => {
		expect(clampRatio(2)).toBe(1);
		expect(clampRatio(-1)).toBe(0);
		expect(clampRatio(NaN)).toBe(0);
		expect(clamp(NaN, 2, 3)).toBe(2);
	});

	it('percentages round and clamp', () => {
		expect(formatPercentage(0.5, 'en-US')).toBe('50%');
		expect(formatPercentage(0.7956, 'en-US')).toBe('80%');
		expect(formatPercentage(1.5, 'en-US')).toBe('100%');
		expect(formatPercentage(-0.2, 'en-US')).toBe('0%');
		expect(formatPercentagePrecise(0.7956, 'en-US')).toBe('79.6%');
		expect(formatPercentagePrecise(0.5, 'en-US')).toBe('50%');
		expect(formatProgressPercentage(42, 'en-US')).toBe('42%');
		expect(formatProgressPercentage(150, 'en-US')).toBe('100%');
	});

	it('counts, items, and numbers use compact notation', () => {
		expect(formatCount(0, 'en-US')).toBe('0');
		expect(formatCount(999, 'en-US')).toBe('999');
		expect(formatCount(1000, 'en-US')).toBe('1K');
		expect(formatCount(1500, 'en-US')).toBe('1.5K');
		expect(formatCount(2_300_000, 'en-US')).toBe('2.3M');
		expect(formatCount(5_000_000_000, 'en-US')).toBe('5B');
		expect(formatItems(1, 'item')).toBe('1 item');
		expect(formatItems(2, 'item')).toBe('2 items');
		expect(formatItems(1500, 'file')).toBe('1.5K files');
		expect(formatNumber(1_234_567, 'en-US')).toBe('1,234,567');
	});

	it('durations degrade through s / m / h / d', () => {
		expect(formatDuration(45)).toBe('45s');
		expect(formatDuration(90)).toBe('1m 30s');
		expect(formatDuration(3661)).toBe('1h 1m');
		expect(formatDuration(90_000)).toBe('1d 1h');
		expect(formatDuration(0)).toBe('0s');
	});
});

describe('storage math: quota derivation (hand-computed)', () => {
	it('severity thresholds fire exactly at 0.8 and 0.95', () => {
		expect(getQuotaSeverity(0.7999)).toBe('ok');
		expect(getQuotaSeverity(0.8)).toBe('warning');
		expect(getQuotaSeverity(0.95)).toBe('critical');
	});

	it('quota usage derives committed / available / ratios from the ledger', () => {
		const quota: StorageQuota = { usedBytes: 3 * GiB, reservedBytes: GiB / 2, totalBytes: 10 * GiB };
		const usage = getQuotaUsage(quota);
		expect(usage.committedBytes).toBe(3758096384); // 3.5 GiB
		expect(usage.availableBytes).toBe(6979321856); // 6.5 GiB
		expect(usage.usedRatio).toBeCloseTo(0.3, 9);
		expect(usage.reservedRatio).toBeCloseTo(0.05, 9);
		expect(usage.occupiedRatio).toBeCloseTo(0.35, 9);
		expect(usage.severity).toBe('ok');
	});

	it('over-commit clamps committed to total and flags critical', () => {
		const over = getQuotaUsage({ usedBytes: 8 * GiB, reservedBytes: 4 * GiB, totalBytes: 10 * GiB });
		expect(over.committedBytes).toBe(10 * GiB);
		expect(over.availableBytes).toBe(0);
		expect(over.severity).toBe('critical');
	});

	it('a zero total yields a safe zeroed breakdown', () => {
		expect(getQuotaUsage({ usedBytes: 5, reservedBytes: 0, totalBytes: 0 })).toEqual({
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
	});

	it('hostile ledger values collapse to zero', () => {
		const dirty = getQuotaUsage({ usedBytes: -3, reservedBytes: NaN, totalBytes: 10 });
		expect([dirty.usedBytes, dirty.reservedBytes, dirty.availableBytes]).toEqual([0, 0, 10]);
	});

	it('quota messages use hand-computed exact strings', () => {
		expect(
			formatQuotaSummary({ usedBytes: 3 * GiB, reservedBytes: 0, totalBytes: 10 * GiB }, 'en-US')
		).toBe('3 GB of 10 GB used');
		expect(
			formatQuotaExceededMessage(
				2 * GiB,
				{ usedBytes: 9 * GiB, reservedBytes: 0, totalBytes: 10 * GiB },
				'en-US'
			)
		).toBe(
			'Not enough storage. This upload needs 2 GB, but only 1 GB is available. Free up 1 GB or remove a file to continue.'
		);
		expect(
			formatQuotaExceededMessage(
				GiB / 2,
				{ usedBytes: 9 * GiB, reservedBytes: 0, totalBytes: 10 * GiB },
				'en-US'
			)
		).toBe(
			'Not enough storage. This upload needs 512 MB, but only 1 GB is available. Free up 0 B or remove a file to continue.'
		); // shortfall floors at zero
	});
});

describe('storage math: timestamps', () => {
	it('toEpochMs accepts every date-like shape and rejects garbage', () => {
		expect(toEpochMs(new Date(1500))).toBe(1500);
		expect(toEpochMs(42)).toBe(42);
		expect(toEpochMs('2026-03-05T00:00:00.000Z')).toBe(Date.UTC(2026, 2, 5));
		expect(toEpochMs(Timestamp.fromMillis(1500))).toBe(1500);
		expect(toEpochMs({ seconds: 2 } as never)).toBe(2000);
		expect(toEpochMs('not a date')).toBeNull();
		expect(toEpochMs(new Date(NaN))).toBeNull();
		expect(toEpochMs(null)).toBeNull();
	});

	it('formatModifiedDate renders an em dash for invalid input', () => {
		expect(formatModifiedDate(new Date(NaN))).toBe('—');
	});
});
