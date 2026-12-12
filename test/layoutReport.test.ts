/*
 * The two reports the layout commands open.
 *
 * They are plain Markdown assembled from the compiler's manifest, so the tests
 * assert the facts a reader needs (both hashes, the disagreement, the object
 * offset) rather than exact prose.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
	displayObjectName,
	formatComparisonReport,
	formatLayoutReport,
	layoutDescription,
} from '../src/common/layoutReport';
import type { BuildCompareResult, SharedLayoutManifest } from '../src/common/types';

const LAYOUT: SharedLayoutManifest = {
	version: 1,
	reserve: 4,
	blocks: [{ stableId: 1, size: 64 }],
	objects: [
		{ name: 'g:.data', stableId: 1, offset: 4, size: 4, initialized: true },
	],
	hash: '0123456789abcdef',
};

describe('layout reports', () => {
	it('strips the assembly prefix from object names', () => {
		assert.equal(displayObjectName('g:.data'), 'data');
		assert.equal(displayObjectName('f:main.local'), 'local');
	});

	it('shows the manifest as readable lines', () => {
		const text = layoutDescription(LAYOUT).join('\n');
		assert.match(text, /hash 0123456789abcdef/);
		assert.match(text, /stableId 1, size 64/);
		assert.match(text, /data: stableId 1, offset 4, size 4/);
	});

	it('renders a single-program report with its hash', () => {
		const report = formatLayoutReport('main.mlgc', LAYOUT);
		assert.match(report, /Shared layout: main\.mlgc/);
		assert.match(report, /0123456789abcdef/);
	});

	it('renders a mismatch with both hashes and the difference', () => {
		const peer: SharedLayoutManifest = {
			...LAYOUT,
			objects: [{ name: 'g:.data', stableId: 1, offset: 8, size: 4, initialized: true }],
			hash: 'fedcba9876543210',
		};
		const compare: BuildCompareResult = {
			peerUri: 'file:///peer.mlgc',
			peerSuccess: true,
			peerLayout: peer,
			peerErrors: [],
			peerWarnings: [],
			comparison: {
				ok: false,
				hash: [LAYOUT.hash, peer.hash],
				differences: ["object 'data' offset: 4 vs 8"],
				warnings: [],
			},
		};
		const report = formatComparisonReport(
			'main.mlgc',
			LAYOUT,
			[],
			[],
			'peer.mlgc',
			compare
		);
		assert.match(report, /\*\*Mismatch\.\*\*/);
		assert.match(report, /0123456789abcdef/);
		assert.match(report, /fedcba9876543210/);
		assert.match(report, /object 'data' offset: 4 vs 8/);
	});
});
