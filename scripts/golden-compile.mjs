/*
 * Pin what the compiler produces, so a change to the compiler -- ours or the
 * author's -- cannot silently alter generated code.
 *
 * The extension is a front end for someone else's compiler. When the output
 * changes, the user has to be told it changed, and the only honest way to know
 * is to have recorded what it was. This compiles every file in
 * `compiler/testers/` and in the positive regression suite
 * `compiler/testers/unit_tests/check/`, and compares a fingerprint per file
 * against `test/golden/compile.json`.
 *
 *   node scripts/golden-compile.mjs            # compare
 *   node scripts/golden-compile.mjs --explain  # ... and show a diff for each one
 *   node scripts/golden-compile.mjs --update   # re-record
 *
 * `--explain` writes the old and new mlog under `out/golden-diff/` and prints a
 * unified diff for every file whose hash moved. The old side is compiled from
 * the revision recorded in the golden file, in a temporary worktree, so it does
 * not depend on the compiler checkout still having that code.
 *
 * `--update` refuses to drop a tester that was recorded and no longer compiles:
 * that is always a regression, and re-recording would erase the evidence. If
 * the tester or its expectation was deliberately removed, `--force-drop`
 * acknowledges it.
 *
 * Only files that compile successfully are recorded. The testers that fail
 * today fail for reasons unrelated to this extension (unimplemented intrinsics,
 * a `targetTypeRaw.duplicate` that does not exist, an undeclared identifier in
 * a codegen path, a test that needs a `.js` compiler extension). Pinning their
 * fingerprints would mean re-recording on every compiler bug fix. A file that
 * *starts* compiling shows up as a new entry and is worth a look; a file that
 * *stops* compiling is always a failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { compileFile, createCompilerApi, withoutCompilerLogs } from './lib/compile-corpus.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compilerDir = path.join(root, 'compiler');
const goldenFile = path.join(root, 'test', 'golden', 'compile.json');

const args = new Set(process.argv.slice(2));
const update = args.has('--update');
const explain = args.has('--explain');
const forceDrop = args.has('--force-drop');

if (forceDrop && !update) {
	usage('--force-drop is only meaningful with --update');
}
if (update && explain) {
	usage('--explain compares, --update re-records; use one or the other');
}
for (const arg of args) {
	if (!['--update', '--explain', '--force-drop'].includes(arg)) usage(`unknown option ${arg}`);
}

const current = JSON.parse(
	execFileSync(process.execPath, [path.join(root, 'scripts', 'compile-hashes.mjs')], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 256 * 1024 * 1024,
		stdio: ['ignore', 'pipe', 'inherit'],
	})
);

const good = Object.fromEntries(
	Object.entries(current)
		.filter(([, entry]) => entry.success)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
);

if (update) runUpdate();

if (!fs.existsSync(goldenFile)) {
	console.error(`No golden file at ${path.relative(root, goldenFile)}. Run: npm run test:golden:update`);
	process.exit(1);
}

const golden = JSON.parse(fs.readFileSync(goldenFile, 'utf8'));
const problems = [];
const mismatched = [];

const revision = compilerRevision();
if (golden.compiler && golden.compiler !== revision) {
	// Not a failure: the compiler moves on its own schedule. Worth saying out
	// loud, though, because it is the first thing to check when a hash moves.
	console.log(`note: recorded against compiler ${golden.compiler}, this is ${revision}.`);
}

// A file that used to compile and no longer does is always a failure, even
// though uncompilable files are not recorded.
for (const [name, entry] of Object.entries(golden.files)) {
	const now = current[name];
	if (!now) {
		problems.push(`${name}: no longer in compiler/testers/`);
		mismatched.push(name);
	} else if (!now.success) {
		problems.push(`${name}: no longer compiles (${firstError(now)})`);
		mismatched.push(name);
	} else if (now.hash !== entry.hash) {
		problems.push(
			`${name}: output changed\n    was ${entry.hash} (${entry.lines} lines)\n    now ${now.hash} (${now.lines} lines)`
		);
		mismatched.push(name);
	}
}

const recorded = new Set(Object.keys(golden.files));
const added = Object.keys(good).filter(name => !recorded.has(name));
if (added.length > 0) {
	console.log(
		`note: ${added.length} tester(s) compile now but were not recorded ` +
			`(${added.slice(0, 5).join(', ')}${added.length > 5 ? ', ...' : ''}). ` +
			'Re-record with: npm run test:golden:update'
	);
}

const failing = Object.keys(current).filter(name => !current[name].success);
console.log(
	`${Object.keys(good).length} of ${Object.keys(current).length} tester(s) compile; ` +
		`${failing.length} do not (not recorded)`
);

if (problems.length === 0) {
	console.log('generated code matches the recorded fingerprints.');
	process.exit(0);
}

console.error(`\n${problems.length} difference(s):`);
for (const problem of problems) console.error(`  ${problem}`);

if (explain) {
	await explainMismatches(mismatched, golden.compiler);
} else {
	console.error('\nRun with --explain to write the old and new output and show a diff.');
}
process.exit(1);

function runUpdate() {
	const previous = recordedGolden();
	const dropped = previous?.files ? Object.keys(previous.files).filter(name => !good[name]) : [];

	if (dropped.length > 0 && !forceDrop) {
		console.error(`\n${dropped.length} recorded tester(s) no longer compile (or are gone):`);
		for (const name of dropped) {
			const now = current[name];
			const reason = !now ? 'no longer in compiler/testers/' : firstError(now);
			console.error(`  ${name}: ${reason}`);
		}
		console.error(
			'\nRefusing to re-record: a tester that stops compiling is a regression,\n' +
				'and dropping it from the golden file would erase that evidence.\n' +
				'Fix the compiler, or pass --force-drop if the tester really was removed\n' +
				'(then say why in the commit message).'
		);
		process.exit(1);
	}

	const added = previous?.files
		? Object.keys(good).filter(name => !previous.files[name])
		: Object.keys(good);
	const changed = previous?.files
		? Object.keys(good).filter(
				name => previous.files[name] && previous.files[name].hash !== good[name].hash
		  )
		: [];

	fs.mkdirSync(path.dirname(goldenFile), { recursive: true });
	fs.writeFileSync(
		goldenFile,
		JSON.stringify({ compiler: compilerRevision(), files: good }, null, '\t') + '\n',
		'utf8'
	);
	console.log(`recorded ${Object.keys(good).length} compiling tester(s) to ${path.relative(root, goldenFile)}`);
	if (added.length > 0) console.log(`  added ${added.length}: ${summarise(added)}`);
	if (changed.length > 0) console.log(`  output changed ${changed.length}: ${summarise(changed)}`);
	if (dropped.length > 0) console.log(`  dropped ${dropped.length}: ${summarise(dropped)} (--force-drop)`);
	process.exit(0);
}

function recordedGolden() {
	try {
		return JSON.parse(fs.readFileSync(goldenFile, 'utf8'));
	} catch {
		return null;
	}
}

/**
 * Write the old and new mlog for each mismatched file and show a diff.
 *
 * The old side is compiled from the revision the golden file was recorded
 * against, in a temporary worktree of the compiler checkout. That revision may
 * have been garbage-collected; then only the new output is written.
 */
async function explainMismatches(names, recordedRevision) {
	const outDir = path.join(root, 'out', 'golden-diff');
	fs.rmSync(outDir, { recursive: true, force: true });
	fs.mkdirSync(outDir, { recursive: true });

	const oldDir = recordedRevision ? addWorktree(recordedRevision) : null;
	if (recordedRevision && !oldDir) {
		console.error(`\nnote: compiler ${recordedRevision} is not in the checkout; only the new output is shown.`);
	}

	try {
		const newApi = await createCompilerApi(compilerDir);
		const oldApi = oldDir ? await createCompilerApi(oldDir) : null;

		console.error(`\nExplaining ${names.length} file(s); full output in ${path.relative(root, outDir)}/`);
		for (const name of names) {
			const base = name.replace(/[\\/]/g, '__');
			const oldEntry = oldDir
				? await withoutCompilerLogs(() => compileFile(oldDir, name, oldApi))
				: null;
			const newEntry = await withoutCompilerLogs(() => compileFile(compilerDir, name, newApi));

			const newFile = path.join(outDir, `${base}.new.mlog`);
			fs.writeFileSync(newFile, newEntry.code ?? '', 'utf8');

			console.error(`\n=== ${name} ===`);
			if (!oldEntry) {
				console.error(`  new: ${relative(newFile)}`);
				continue;
			}

			const oldFile = path.join(outDir, `${base}.old.mlog`);
			fs.writeFileSync(oldFile, oldEntry.code ?? '', 'utf8');
			console.error(`  old: ${relative(oldFile)}`);
			console.error(`  new: ${relative(newFile)}`);

			const diff = spawnSync(
				'git',
				[
					'diff',
					'--no-index',
					'--color=never',
					'--unified=3',
					'--',
					path.basename(oldFile),
					path.basename(newFile),
				],
				{ cwd: outDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
			);
			if (diff.error) {
				console.error(`  (could not run git diff: ${diff.error.message})`);
			} else if (diff.stdout) {
				printDiff(diff.stdout);
			} else {
				console.error('  (the outputs are byte-identical; the compiled file failed differently)');
			}
		}
	} finally {
		if (oldDir) removeWorktree(oldDir);
	}
}

function addWorktree(revision) {
	const dir = path.join(
		os.tmpdir(),
		`mindc-golden-${Date.now()}-${Math.random().toString(36).slice(2)}`
	);
	const result = spawnSync('git', ['-C', compilerDir, 'worktree', 'add', '--detach', dir, revision], {
		encoding: 'utf8',
	});
	if (result.error || result.status !== 0) return null;
	return dir;
}

function removeWorktree(dir) {
	spawnSync('git', ['-C', compilerDir, 'worktree', 'remove', '--force', dir], { encoding: 'utf8' });
	fs.rmSync(dir, { recursive: true, force: true });
}

function printDiff(text) {
	const lines = text.replace(/\n$/, '').split('\n');
	const limit = 100;
	for (const line of lines.slice(0, limit)) console.error(`  ${line}`);
	if (lines.length > limit) {
		console.error(`  ... ${lines.length - limit} more line(s); see the files above.`);
	}
}

function relative(file) {
	return path.relative(root, file).split(path.sep).join('/');
}

function summarise(names) {
	const shown = names.slice(0, 5).join(', ');
	return `${shown}${names.length > 5 ? ', ...' : ''}`;
}

function firstError(entry) {
	const error = entry.errors?.[0] ?? entry.threw ?? 'unknown';
	return String(error).split('\n')[0];
}

/**
 * Which compiler produced these fingerprints.
 *
 * Recorded alongside the hashes so that a mismatch can be attributed straight
 * away: the compiler has its own repository, on its own schedule, and most
 * output changes come from there rather than from us.
 */
function compilerRevision() {
	try {
		return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
			cwd: compilerDir,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		return null;
	}
}

function usage(message) {
	console.error(`golden-compile: ${message}`);
	process.exit(2);
}
