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
 * The corpus and the fingerprint live in `scripts/lib/compile-corpus.mjs`;
 * `golden-compile.mjs --explain` uses the same code for a single file.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compileCorpus, withoutCompilerLogs } from './lib/compile-corpus.mjs';

// `fileURLToPath`, not `new URL(...).pathname`: on Windows the latter starts
// with a slash, and path.resolve then doubles the drive letter.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.resolve(process.argv[2] ?? path.join(root, 'compiler'));

const result = await withoutCompilerLogs(() => compileCorpus(dir));

// The full output is only needed by `--explain`, not by the JSON dump.
for (const entry of Object.values(result)) delete entry.code;

process.stdout.write(JSON.stringify(result, null, 1));
