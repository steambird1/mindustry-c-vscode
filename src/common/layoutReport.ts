/*
 * Rendering the shared-memory layout for the user.
 *
 * The compiler's manifest is the ABI-relevant half of the memory layout: the
 * shared blocks in declaration order and every shared object in allocation
 * order. Two programs are compatible exactly when this agrees, so the report
 * shows the hashes first and the disagreement second.
 *
 * Kept free of VS Code so it can be unit-tested with the rest of the compiler
 * adapters.
 */

import type {
	BuildCompareResult,
	CompilerDiagnostic,
	SharedLayoutManifest,
} from './types';

/** Object names are assembly symbols (`g:.data`); readers do not need the prefix. */
export function displayObjectName(name: string): string {
	const text = String(name ?? '');
	const cleaned = text.replace(/^g:\.?/, '').replace(/^f:[^.]+\./, '');
	return cleaned || text || '(unnamed object)';
}

function cellCount(value: number): string {
	return Number.isFinite(value) ? String(value) : '?';
}

/** Human-readable manifest lines, matching the compiler's own dump. */
export function layoutDescription(manifest: SharedLayoutManifest | null | undefined): string[] {
	if (!manifest) return ['(no shared layout: the program did not finish generating code)'];
	const lines = [
		`hash ${manifest.hash}`,
		`version ${manifest.version}, reserve ${manifest.reserve} cells`,
		'',
		`Shared blocks (${manifest.blocks.length}):`,
	];
	if (manifest.blocks.length === 0) lines.push('  (none)');
	for (const [index, block] of manifest.blocks.entries()) {
		lines.push(
			`  #${index + 1}: stableId ${cellCount(block.stableId)}, size ${cellCount(block.size)}`
		);
	}
	lines.push('', `Shared objects (${manifest.objects.length}):`);
	if (manifest.objects.length === 0) lines.push('  (none)');
	for (const object of manifest.objects) {
		lines.push(
			`  ${displayObjectName(object.name)}: stableId ${cellCount(object.stableId)}, ` +
				`offset ${cellCount(object.offset)}, size ${cellCount(object.size)}` +
				(object.initialized === false ? ', not initialized' : '')
		);
	}
	return lines;
}

function diagnosticLines(
	diagnostics: readonly CompilerDiagnostic[],
	empty: string
): string[] {
	if (diagnostics.length === 0) return [`- ${empty}`];
	return diagnostics.map(diagnostic => {
		const where =
			diagnostic.line !== undefined
				? `${diagnostic.line}${diagnostic.column !== undefined ? `:${diagnostic.column}` : ''}: `
				: '';
		return `- ${where}${diagnostic.message}`;
	});
}

/** One program's layout, for "Show Shared Layout". */
export function formatLayoutReport(
	label: string,
	manifest: SharedLayoutManifest | null | undefined,
	errors: readonly CompilerDiagnostic[] = [],
	warnings: readonly CompilerDiagnostic[] = []
): string {
	const lines = [
		`# Shared layout: ${label}`,
		'',
		'This is the cross-program ABI the build produced. Two processors that share',
		'memory must declare the same shared blocks, in the same order, with the',
		'same stable ids, and place the same shared objects on the same cells.',
		'',
		'```text',
		...layoutDescription(manifest),
		'```',
	];
	if (errors.length > 0) {
		lines.push('', '## Errors', '', ...diagnosticLines(errors, 'none'));
	}
	if (warnings.length > 0) {
		lines.push('', '## Warnings', '', ...diagnosticLines(warnings, 'none'));
	}
	return `${lines.join('\n')}\n`;
}

/** Two programs side by side, for "Compare Shared Layout with Another Program". */
export function formatComparisonReport(
	mainLabel: string,
	mainLayout: SharedLayoutManifest | null | undefined,
	mainErrors: readonly CompilerDiagnostic[],
	mainWarnings: readonly CompilerDiagnostic[],
	peerLabel: string,
	compare: BuildCompareResult
): string {
	const comparison = compare.comparison;
	const lines = [
		`# Shared layout comparison: ${mainLabel} ↔ ${peerLabel}`,
		'',
		comparison
			? comparison.ok
				? '**Match.** The two programs agree on the shared-memory ABI.'
				: '**Mismatch.** The two programs place different data in shared memory.'
			: '**No comparison.** At least one program did not produce a shared layout.',
		'',
		'| | main | peer |',
		'| --- | --- | --- |',
		`| program | \`${mainLabel}\` | \`${peerLabel}\` |`,
		`| hash | \`${mainLayout?.hash ?? '(none)'}\` | \`${compare.peerLayout?.hash ?? '(none)'}\` |`,
		`| shared blocks | ${mainLayout?.blocks.length ?? '?'} | ${compare.peerLayout?.blocks.length ?? '?'} |`,
		`| shared objects | ${mainLayout?.objects.length ?? '?'} | ${compare.peerLayout?.objects.length ?? '?'} |`,
	];
	if (comparison) {
		lines.push('', '## Differences', '');
		lines.push(
			...(comparison.differences.length > 0
				? comparison.differences.map(difference => `- ${difference}`)
				: ['- none'])
		);
		if (comparison.warnings.length > 0) {
			lines.push('', '## Warnings', '');
			lines.push(...comparison.warnings.map(warning => `- ${warning}`));
		}
	}
	if (mainErrors.length > 0 || compare.peerErrors.length > 0) {
		lines.push('', '## Compile errors', '');
		if (mainErrors.length > 0) {
			lines.push(`### ${mainLabel}`, '', ...diagnosticLines(mainErrors, 'none'));
		}
		if (compare.peerErrors.length > 0) {
			lines.push(`### ${peerLabel}`, '', ...diagnosticLines(compare.peerErrors, 'none'));
		}
	}
	if (mainWarnings.length > 0 || compare.peerWarnings.length > 0) {
		lines.push('', '## Compile warnings', '');
		if (mainWarnings.length > 0) {
			lines.push(`### ${mainLabel}`, '', ...diagnosticLines(mainWarnings, 'none'));
		}
		if (compare.peerWarnings.length > 0) {
			lines.push(`### ${peerLabel}`, '', ...diagnosticLines(compare.peerWarnings, 'none'));
		}
	}
	lines.push(
		'',
		`## ${mainLabel} layout`,
		'',
		'```text',
		...layoutDescription(mainLayout),
		'```',
		'',
		`## ${peerLabel} layout`,
		'',
		'```text',
		...layoutDescription(compare.peerLayout),
		'```'
	);
	return `${lines.join('\n')}\n`;
}
