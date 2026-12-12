/*
 * Compile every file in a compiler checkout and print a fingerprint per file.
 *
 * Used by `verify-patch-neutrality.mjs`. Kept separate because it is also the
 * easiest way to see what a compiler change actually did: run it against two
 * trees and diff the JSON.
 *
 *   node scripts/compile-hashes.mjs [compilerDir]
 *
 * The fingerprint is deliberately wider than "did it succeed": the generated
 * code's hash and line count, plus every error and warning with its position.
 * A patch that changed the order of two warnings would show up here even though
 * the output is byte-identical.
 *
 * Two corpora are compiled:
 *
 *   - `testers/*.c`, the author's standalone samples;
 *   - `testers/unit_tests/check/*.c`, the positive regression suite.
 *
 * `unit_tests/negative/` is deliberately left out: those files must fail, and a
 * fingerprint of "it failed" would pin the wording of every diagnostic. The
 * `nomem/` suite is also left out because it is defined by compiling with no
 * memory blocks at all, which this one-size-fits-all harness does not do.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { loadCompilerExports, loadCompilerModule } from './lib/load-compiler.mjs';

// `fileURLToPath`, not `new URL(...).pathname`: on Windows the latter starts
// with a slash, and path.resolve then doubles the drive letter.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(process.argv[2] ?? path.join(root, 'compiler'));

const { Compiler } = await loadCompilerExports(dir, ['Compiler']);
const { MemoryBlock } = await loadCompilerModule(dir, 'mindcGeneratorBase.js', ['MemoryBlock']);
const { AttributeClass } = await loadCompilerModule(dir, 'mindcBase.js', ['AttributeClass']);

// The compiler logs progress to the console; this script owns stdout.
console.log = () => {};
console.debug = () => {};
console.info = () => {};

const testDir = path.join(dir, 'testers');
const checkDir = path.join(testDir, 'unit_tests', 'check');

/*
 * Answer the compiler's `fetch('/include/...')` from the checkout itself.
 *
 * With no include resolver installed, the lexer reads a header through
 * `fetch`; there is no browser here. This also works on a tree with patch 0002
 * reverted, which is what `verify-patch-neutrality.mjs` compiles.
 */
const includeRoot = path.join(dir, 'include');
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
	const target = String(url ?? '');
	if (target.startsWith('/include/')) {
		const file = path.join(includeRoot, target.slice('/include/'.length));
		if (fs.existsSync(file)) {
			return new Response(fs.readFileSync(file, 'utf8'), { status: 200 });
		}
		return new Response('Not found', { status: 404 });
	}
	return nativeFetch(url, options);
};

const files = fs.readdirSync(testDir).filter(file => file.endsWith('.c'));
if (fs.existsSync(checkDir)) {
	for (const file of fs.readdirSync(checkDir)) {
		if (file.endsWith('.c')) files.push(path.join('unit_tests', 'check', file));
	}
}
files.sort();

/*
 * `cell1` is the default block, and most files only need it. A few `memsp`
 * tests deliberately start from `bank1` and rely on `bank1` being immediately
 * followed by `bank2` (flat address 60 lands in bank2's slot 4), so those two
 * are added only for the files that name them. Adding them everywhere would
 * change the address layout of every other file and invalidate its fingerprint.
 *
 * Shared-memory tests are a third case: the compiler defaults a block to
 * private, so a single `cell1` is not enough for them. They use the upstream
 * test harness's default set (two private blocks and one shared block) unless
 * the file carries its own `// MEMORY:` annotation, exactly as
 * `testers/tools/runsim.mjs` does. Their own annotations name different banks.
 */
function parseMemoryAnnotation(source) {
	const match = String(source).match(/\/\/\s*MEMORY:\s*([^\n]*)/);
	if (!match) return null;
	const blocks = [];
	for (const part of match[1].split(',')) {
		const [name, rest] = part.split('=').map(value => value.trim());
		if (!name || !rest) continue;
		const [sizeText, roleText, stableText] = rest.split(':').map(value => value.trim());
		const size = parseInt(sizeText);
		if (!Number.isInteger(size) || size <= 0) continue;
		const stableId = stableText ? parseInt(stableText) : null;
		blocks.push({
			name,
			size,
			role: roleText === 'shared' ? 'shared' : 'private',
			stableId: Number.isInteger(stableId) ? stableId : null,
		});
	}
	return blocks.length ? blocks : null;
}

function memoryFor(source) {
	const annotated = parseMemoryAnnotation(source);
	if (annotated) {
		return annotated.map(
			block =>
				new MemoryBlock(block.name, block.size, {
					role: block.role,
					stableId: block.stableId,
				})
		);
	}

	if (/\bshared\b/.test(source)) {
		return [
			new MemoryBlock('bank1', 64, { role: 'private' }),
			new MemoryBlock('bank1b', 64, { role: 'private' }),
			new MemoryBlock('bank2', 64, { role: 'shared' }),
		];
	}

	const blocks = [new MemoryBlock('cell1', 64)];
	if (/\bmemsp\s*\(\s*(?:bank1|bank2)\b/.test(source)) {
		blocks.push(new MemoryBlock('bank1', 64), new MemoryBlock('bank2', 64));
	}
	return blocks;
}

const result = {};
for (const file of files) {
	const name = file.split(path.sep).join('/');
	const source = fs.readFileSync(path.join(testDir, file), 'utf8');
	try {
		const compiler = new Compiler(source, memoryFor(source), new AttributeClass());
		const outcome = await compiler.compile();
		const code = outcome.code ?? '';
		result[name] = {
			success: Boolean(outcome.success),
			hash: crypto.createHash('md5').update(code).digest('hex').slice(0, 12),
			lines: code === '' ? 0 : code.split('\n').length,
			errors: (outcome.errors ?? []).map(describe),
			warnings: (outcome.warnings ?? []).map(describe),
			fatal: outcome.fatalError ? String(outcome.fatalError).split('\n')[0] : null,
		};
	} catch (error) {
		result[name] = { success: false, threw: String(error.message).split('\n')[0].trim() };
	}
}

process.stdout.write(JSON.stringify(result, null, 1));

/**
 * A diagnostic's position is where a behaviour change is most likely to hide.
 *
 * Stack frames are stripped. An "Internal parser error" carries the whole trace
 * in its message, and every frame is a file path plus a line number inside the
 * compiler: moving code around shifts every one of them, so comparing traces
 * between a patched and an unpatched tree reports differences that are not
 * behaviour. The first line -- the reason -- is kept.
 */
function describe(diagnostic) {
	const message = String(diagnostic.message).split('\n')[0];
	return `${diagnostic.line}:${diagnostic.column} ${message}`;
}
