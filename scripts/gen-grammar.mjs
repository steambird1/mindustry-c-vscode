/*
 * Generate the TextMate grammars from the compiler's own tables.
 *
 * The compiler already knows every keyword, instruction, operator and `@`
 * content id it accepts. Rather than hand-maintaining a list in this
 * repository (which is how grammars rot), we import those tables from
 * `compiler/` and write the grammar from them. A Mindustry update that adds a
 * content id shows up in the editor after `npm run gen`.
 *
 *   node scripts/gen-grammar.mjs            # write grammars + tables.json
 *   node scripts/gen-grammar.mjs --check    # fail if the output is stale
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCompilerModule } from './lib/load-compiler.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compilerDir = process.env.MINDC_COMPILER_DIR ?? path.join(root, 'compiler');
const check = process.argv.includes('--check');

if (!fs.existsSync(path.join(compilerDir, 'mindcLexer.js'))) {
	console.error(
		`Cannot find the Mindustry-C compiler at ${compilerDir}.\n` +
			'Set MINDC_COMPILER_DIR, or place the compiler repository in ./compiler.'
	);
	process.exit(2);
}

const { KEYWORDS, SPECIAL_INSTRUCTIONS, OPERATORS, PUNCTUATORS } = await loadCompilerModule(
	compilerDir,
	'mindcLexer.js',
	['KEYWORDS', 'SPECIAL_INSTRUCTIONS', 'OPERATORS', 'PUNCTUATORS']
);
const { CONTENT_ORDER, DEFAULT_CONTENT_NAMES, CONTENT_CATEGORIES } = await loadCompilerModule(
	compilerDir,
	'mindcContent.js',
	['CONTENT_ORDER', 'DEFAULT_CONTENT_NAMES', 'CONTENT_CATEGORIES']
);

/*
 * Content ids as source spells them. The tables (and mlog) use hyphens, but the
 * lexer only accepts identifier characters, so `@thorium-reactor` is written
 * `@thorium_reactor`; the compiler normalises it back. Highlighting has to match
 * the source, or every hyphenated content id falls through to the generic
 * `@name` rule.
 */
const SOURCE_CONTENT_NAMES = Object.fromEntries(
	CONTENT_CATEGORIES.map(category => [
		category,
		(DEFAULT_CONTENT_NAMES[category] ?? []).map(name => name.replace(/-/g, '_')),
	])
);

/*
 * The compiler keeps its builtin function table inside
 * `SemanticAnalyzer#initializeBuiltinFunctions`, as data rather than as an
 * export. Rather than duplicating that list here (which would rot the moment a
 * builtin is added), read the source and pull the entries out. This is a build
 * script, not runtime code, and a parse failure is loud.
 *
 * Each entry is one line:
 *
 *   { name: 'draw', returnType: 'void', parameters: ['string_t'], hasVarArgs: true },
 */
const semanticSource = fs.readFileSync(
	path.join(compilerDir, 'mindcSemantic.js'),
	'utf8'
);
const builtinBlock = semanticSource.match(
	/initializeBuiltinFunctions\(\)\s*\{[\s\S]*?const builtins = \[([\s\S]*?)\n\s{4,8}\];/
);
if (!builtinBlock) {
	console.error('Could not find the builtin table in mindcSemantic.js');
	process.exit(1);
}
const BUILTIN_ENTRIES = builtinBlock[1]
	.split('\n')
	.filter(line => /\{\s*name:/.test(line))
	.map(line => {
		const name = line.match(/name:\s*'([^']+)'/)?.[1];
		const returnType = line.match(/returnType:\s*'([^']+)'/)?.[1];
		const parameters = line.match(/parameters:\s*\[([^\]]*)\]/)?.[1];
		if (!name || !returnType || parameters === undefined) {
			console.error(`Could not parse a builtin entry:\n  ${line.trim()}`);
			process.exit(1);
		}
		return {
			name,
			returnType,
			parameters: [...parameters.matchAll(/'([^']+)'/g)].map(match => match[1]),
			hasVarArgs: /hasVarArgs:\s*true/.test(line),
			special: /special:\s*'[^']+'/.test(line),
		};
	});
const RUNTIME_BUILTIN_FUNCTIONS = [...new Set(BUILTIN_ENTRIES.map(entry => entry.name))].sort();
if (
	RUNTIME_BUILTIN_FUNCTIONS.length < 20 ||
	BUILTIN_ENTRIES.length !== RUNTIME_BUILTIN_FUNCTIONS.length
) {
	console.error(
		`Found ${BUILTIN_ENTRIES.length} builtin entries and ` +
			`${RUNTIME_BUILTIN_FUNCTIONS.length} names; the compiler's table probably moved.`
	);
	process.exit(1);
}

/*
 * `sizeof`, `lenof`, `widthof` and `array` are intrinsics, not runtime
 * builtins: the parser/semantic pass recognises them by name and folds them
 * (or consumes the declaration) before ordinary call resolution. Because they
 * are absent from `initializeBuiltinFunctions`, the generated grammar and the
 * completion/signature tables used to miss them -- `lenof` completely, and
 * `sizeof`/`widthof` only as keywords.
 *
 * Read the names from the compiler instead of hand-copying them. The shapes
 * below are deliberately narrow: a compiler refactor that moves either special
 * case fails the build here rather than silently dropping the names again.
 */
const compileTimeBlock = semanticSource.match(
	/foldCompileTimeFunction\s*\([^)]*\)\s*\{[\s\S]*?if \(name !== ([^)]*)\) return false;/
);
if (!compileTimeBlock) {
	console.error('Could not find the compile-time function names in mindcSemantic.js');
	process.exit(1);
}
const COMPILE_TIME_NAMES = [
	...new Set([...compileTimeBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1])),
];
if (COMPILE_TIME_NAMES.length < 3) {
	console.error(
		`Only found ${COMPILE_TIME_NAMES.length} compile-time function names; ` +
			"the compiler's fold probably moved."
	);
	process.exit(1);
}

const arrayDirectiveBlock = semanticSource.match(
	/consumeArrayDirective\s*\([^)]*\)\s*\{[\s\S]*?callee\.name !== '([^']+)'/
);
if (!arrayDirectiveBlock) {
	console.error('Could not find the array() directive name in mindcSemantic.js');
	process.exit(1);
}
const ARRAY_DIRECTIVE = arrayDirectiveBlock[1];

const COMPILE_TIME_FUNCTIONS = [
	...new Set([...COMPILE_TIME_NAMES, ARRAY_DIRECTIVE]),
].sort();
const BUILTIN_FUNCTIONS = [
	...new Set([...RUNTIME_BUILTIN_FUNCTIONS, ...COMPILE_TIME_FUNCTIONS]),
].sort();

/*
 * `@this`, `@time`, ... live in `SemanticAnalyzer`'s `specialTypes` map, keyed
 * by their sigil. This used to be a hand-kept list in generatedTables.ts, and
 * it had already drifted -- `@unit` was missing.
 */
const processorBlock = semanticSource.match(/specialTypes\s*=\s*\{([\s\S]*?)\n\s*\};/);
if (!processorBlock) {
	console.error('Could not find specialTypes in mindcSemantic.js');
	process.exit(1);
}
const PROCESSOR_VARIABLES = [
	...new Set(
		[...processorBlock[1].matchAll(/'@([A-Za-z_]\w*)'\s*:/g)].map(match => match[1])
	),
].sort();
if (PROCESSOR_VARIABLES.length < 10) {
	console.error(
		`Only found ${PROCESSOR_VARIABLES.length} processor variables; the compiler's table probably moved.`
	);
	process.exit(1);
}

/*
 * Some types are not keywords: the parser recognises them by name while it
 * parses a declaration (`device`, `content_t`, `string_t`, ...). That list is
 * the same gate a declaration goes through, so reading it keeps the grammar
 * and completion in step with the compiler -- and it had already drifted: the
 * hand-kept type list was missing `string_t` and the `*_t` content types.
 */
const parserSource = fs.readFileSync(path.join(compilerDir, 'mindcParser.js'), 'utf8');
const specialsBlock = parserSource.match(/const specials = \[([^\]]*)\]/);
if (!specialsBlock) {
	console.error("Could not find the parser's special type list in mindcParser.js");
	process.exit(1);
}
const SPECIAL_TYPES = [...specialsBlock[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
if (SPECIAL_TYPES.length < 5) {
	console.error(
		`Only found ${SPECIAL_TYPES.length} special types; the parser's list probably moved.`
	);
	process.exit(1);
}

/* ------------------------------------------------------------------ *
 * 1. Vocabulary
 * ------------------------------------------------------------------ */

// Keyword spellings, minus the preprocessor directives: those are handled by a
// dedicated rule that colours the whole logical line.
const KEYWORD_LIST = Object.keys(KEYWORDS).filter(word => !word.startsWith('#'));
// `draw`, `print`, `read`, ... are special instructions, and get their own scope.
const INSTRUCTION_LIST = Object.keys(SPECIAL_INSTRUCTIONS);

/*
 * Signatures for completion detail and signature help, rendered from the
 * compiler's own table. They used to be kept by hand here, and had already
 * gone stale: `control`, `radar`, `uradar`, `lookup` and `asm` still said
 * `char` after the dialect moved to `string_t`.
 *
 * A `special` builtin takes its arguments in a form the table does not list
 * (`set`, `op`, `jump`, ...), so it keeps the `…` placeholder unless the table
 * gives it real parameters.
 */
/*
 * The compile-time intrinsics have no `initializeBuiltinFunctions` entry to
 * render, so their signatures are written here. The names come from the
 * compiler, and every extracted name must have an entry -- otherwise a new
 * intrinsic would be silently listed with no completion detail or signature.
 */
const COMPILE_TIME_SIGNATURES = {
	sizeof: 'int sizeof(type_or_expr)',
	lenof: 'int lenof(array)',
	widthof: 'int widthof(type_or_expr)',
	array: 'array(string_t layout, …)',
};
for (const name of COMPILE_TIME_FUNCTIONS) {
	if (!COMPILE_TIME_SIGNATURES[name]) {
		console.error(
			`No signature for compile-time intrinsic '${name}'; add it to ` +
				'COMPILE_TIME_SIGNATURES in gen-grammar.mjs.'
		);
		process.exit(1);
	}
}

const BUILTIN_SIGNATURES = {
	...Object.fromEntries(
		BUILTIN_ENTRIES.map(entry => {
			const varargs = entry.hasVarArgs || (entry.special && entry.parameters.length === 0);
			const parameters = entry.parameters.join(', ');
			const list = varargs ? (parameters ? `${parameters}, …` : '…') : parameters;
			return [entry.name, `${entry.returnType} ${entry.name}(${list})`];
		})
	),
	...Object.fromEntries(
		COMPILE_TIME_FUNCTIONS.map(name => [name, COMPILE_TIME_SIGNATURES[name]])
	),
};

// Types the dialect adds on top of C: the parser's special types, plus the
// qualifiers and header typedefs that read like types: `device` is a connected
// building, `content_t` a content constant, `null_t` the absence of a value.
const EXTRA_TYPES = [
	...new Set([
		...SPECIAL_TYPES,
		'pdlist_t',
		'bool',
		'inline',
		'auto',
		'near',
		'byname',
		'remote',
		'widthof',
		'true',
		'false',
		'null',
	]),
];

/* ------------------------------------------------------------------ *
 * 2. TextMate grammar
 * ------------------------------------------------------------------ */

// Spellings of the C type keywords, taken from the lexer's KEYWORDS map so we
// colour exactly what the lexer accepts.
const TOKEN_TYPE_SPELLINGS = Object.keys(KEYWORDS).filter(word =>
	/^(INT|CHAR|DOUBLE|FLOAT|LONG|SHORT|SIGNED|UNSIGNED|VOID|BOOL|STRUCT|UNION|ENUM)$/.test(
		KEYWORDS[word]
	)
);

const escapeForRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Longest first: `printflush` must win over `print`.
const alternation = words =>
	[...new Set(words)].sort((a, b) => b.length - a.length).map(escapeForRegex).join('|');

const rule = (name, match) => ({ name, match });

const mlgcGrammar = {
	$schema:
		'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
	name: 'Mindustry-C',
	scopeName: 'source.mlgc',
	fileTypes: ['mlgc'],
	patterns: [
		{ include: '#comments' },
		{ include: '#directives' },
		{ include: '#asm' },
		{ include: '#strings' },
		{ include: '#numbers' },
		{ include: '#content-constants' },
		{ include: '#processor-vars' },
		{ include: '#instructions' },
		{ include: '#builtin-functions' },
		{ include: '#types' },
		{ include: '#keywords' },
		{ include: '#operators' },
	],
	repository: {
		comments: {
			patterns: [
				rule('comment.line.double-slash.mlgc', '//.*$'),
				// A `match` here would scope only the opening `/*`; the block has to
				// run to `*/` so the whole comment -- across lines -- stays comment.
				{
					name: 'comment.block.mlgc',
					begin: '/\\*',
					end: '\\*/',
				},
			],
		},
		directives: {
			// One logical line, with backslash continuation.
			name: 'meta.preprocessor.mlgc',
			begin: '(?<=^|\\n)(\\s*)(#)\\s*(include|define|undef|if|ifdef|ifndef|else|elif|endif|pragma)\\b',
			beginCaptures: {
				'2': { name: 'punctuation.definition.keyword.mlgc' },
				'3': { name: 'keyword.control.directive.mlgc' },
			},
			end: '(?<!\\\\)(?=\\n|$)',
			patterns: [
				{ include: '#directive-arguments' },
				rule('constant.character.string.mlgc', '"[^"]*"'),
			],
		},
		'directive-arguments': {
			patterns: [
				rule('keyword.control.directive.mlgc', '\\b(include|define|undef|pragma)\\b'),
				rule('constant.numeric.mlgc', '\\b\\d+(\\.\\d+)?\\b'),
				rule('entity.name.tag.mlgc', '@[A-Za-z_][A-Za-z0-9_]*'),
			],
		},
		asm: {
			name: 'meta.asm.mlgc',
			begin: '\\b(asm)\\s*\\(',
			beginCaptures: { '1': { name: 'keyword.control.asm.mlgc' } },
			end: '\\)',
			patterns: [
				rule('string.quoted.other.mlgc', '"[^"]*"'),
				rule('support.function.mlog.mlgc', '\\b[a-z]+\\b'),
			],
		},
		strings: {
			patterns: [
				/*
				 * Written out rather than through `rule`: a TextMate rule cannot
				 * carry both `match` and `begin`/`end`. When it does, `match` wins
				 * and the block is dropped -- which is why a string used to
				 * highlight as two lone quotation marks.
				 */
				{
					name: 'string.quoted.double.mlgc',
					begin: '"',
					end: '"',
					patterns: [{ include: '#escapes' }],
				},
				{
					// The lexer calls these CHARACTER: `'a'` is an int holding the
					// code of `a`, not a string of length one.
					name: 'constant.character.mlgc',
					begin: "'",
					end: "'",
					patterns: [{ include: '#escapes' }],
				},
			],
		},
		escapes: {
			patterns: [rule('constant.character.escape.mlgc', '\\\\.')],
		},
		numbers: {
			patterns: [
				rule('constant.numeric.hex.mlgc', '\\b0[xX][0-9a-fA-F]+\\b'),
				rule(
					'constant.numeric.mlgc',
					'\\b\\d+(\\.\\d+)?([eE][+-]?\\d+)?[fFlLuU]*\\b'),
			],
		},
		'content-constants': {
			// @copper, @water, @flarer, @conveyor -- ids come from the compiler.
			patterns: [
				rule(
					'constant.language.content-item.mlgc',
					`(?<![\\w@])(${alternation(SOURCE_CONTENT_NAMES.item ?? [])})\\b`,
					'constant.language.item.mlgc'
				),
				rule(
					'constant.language.content-liquid.mlgc',
					`(?<![\\w@])(${alternation(SOURCE_CONTENT_NAMES.liquid ?? [])})\\b`,
					'constant.language.liquid.mlgc'
				),
				rule(
					'constant.language.content-unit.mlgc',
					`(?<![\\w@])(${alternation(SOURCE_CONTENT_NAMES.unit ?? [])})\\b`,
					'constant.language.unit.mlgc'
				),
				rule(
					'constant.language.content-block.mlgc',
					`(?<![\\w@])(${alternation(SOURCE_CONTENT_NAMES.block ?? [])})\\b`,
					'constant.language.block.mlgc'
				),
			],
		},
		'processor-vars': {
			// @this, @time, @links, @mapw ... the processor's own variables.
			patterns: [
				rule(
					'variable.language.processor.mlgc',
					'@\\b(this|thisx|thisy|links|ipt|pi|e|degToRad|radToDeg|time|tick|second|minute|waveNumber|waveTime|mapw|maph|server|client|clientLocale|clientName|clientTeam|clientUnit|clientMobile|blockCount|unitCount|itemCount|liquidCount|unit)\\b'),
				// A `@name` that is not a known content: `#pragma var(int, @mine)`.
				rule('variable.other.constant.mlgc', '@[A-Za-z_][A-Za-z0-9_]*'),
			],
		},
		instructions: {
			patterns: [
				rule(
					'keyword.control.instruction.mlgc',
					`\\b(${alternation(INSTRUCTION_LIST)})\\b(?=\\s*\\()`),
			],
		},
		'builtin-functions': {
			patterns: [
				rule(
					'support.function.builtin.mlgc',
					`\\b(${alternation(BUILTIN_FUNCTIONS)})\\b(?=\\s*\\()`),
			],
		},
		types: {
			patterns: [
				rule(
					'storage.type.mlgc',
					`\\b(${alternation([
						...TOKEN_TYPE_SPELLINGS,
						...EXTRA_TYPES,
					])})\\b`),
				// A builtin type as a pointer: `int*`, `device*`.
				rule('storage.type.pointer.mlgc', '(?<=\\*)\\s*(?=const\\b)'),
			],
		},
		keywords: {
			patterns: [
				rule(
					'keyword.control.mlgc',
					`\\b(${alternation(KEYWORD_LIST)})\\b`),
			],
		},
		operators: {
			patterns: [
				rule('keyword.operator.mlgc', `(?:${Object.keys(OPERATORS).map(escapeForRegex).join('|')})`),
				rule('keyword.operator.mlgc', '(?:;|,|\\.|\\?|\\(|\\)|\\[|\\]|\\{|\\})'),
			],
		},
	},
};

const mlogGrammar = {
	$schema:
		'https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json',
	name: 'Mindustry Logic',
	scopeName: 'source.mlog',
	fileTypes: ['mlog'],
	patterns: [
		rule('comment.line.double-slash.mlog', '^//.*$'),
		{
			name: 'meta.instruction.mlog',
			match: '^\\s*([a-z]+)(.*)$',
			captures: {
				'1': { name: 'keyword.operator.mlog' },
				'2': { name: 'meta.arguments.mlog' },
			},
		},
		// Instructions and runtime builtin functions both appear as bare words in
		// mlog. The compile-time intrinsics never reach generated mlog, so they
		// are deliberately left out here.
		rule(
			'keyword.operator.mlog',
			`\\b(${alternation([...INSTRUCTION_LIST, ...RUNTIME_BUILTIN_FUNCTIONS])})\\b`),
		rule('string.quoted.double.mlog', '"[^"]*"'),
		rule('constant.character.mlog', "'[^']'"),
		rule('constant.numeric.mlog', '(?<![\\w-])-?\\d+(\\.\\d+)?\\b'),
		rule('variable.language.link.mlog', '\\b[a-zA-Z_][A-Za-z0-9_]*\\b'),
		rule('punctuation.separator.mlog', '[ \\t]+'),
	],
};

/* ------------------------------------------------------------------ *
 * 3. Output
 * ------------------------------------------------------------------ */

const targets = [
	['syntaxes/mlgc.tmLanguage.json', mlgcGrammar],
	['syntaxes/mlog.tmLanguage.json', mlogGrammar],
];

let stale = false;
for (const [relative, value] of targets) {
	const file = path.join(root, relative);
	const text = JSON.stringify(value, null, '\t') + '\n';
	if (check) {
		const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
		if (current !== text) {
			stale = true;
			console.error(`stale: ${relative} (run: npm run gen)`);
		}
		continue;
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text, 'utf8');
	console.log(`wrote ${relative}`);
}

// The same tables, in a form the extension can import at runtime.
const tables = {
	generatedFrom: path.relative(root, compilerDir).split(path.sep).join('/'),
	keywords: KEYWORD_LIST.sort(),
	instructions: INSTRUCTION_LIST.sort(),
	builtinFunctions: BUILTIN_FUNCTIONS,
	builtinSignatures: BUILTIN_SIGNATURES,
	compileTimeFunctions: COMPILE_TIME_FUNCTIONS,
	processorVariables: PROCESSOR_VARIABLES,
	extraTypes: EXTRA_TYPES.sort(),
	operators: Object.keys(OPERATORS).sort(),
	punctuators: Object.keys(PUNCTUATORS).sort(),
	contentNames: Object.fromEntries(CONTENT_CATEGORIES.map(c => [c, DEFAULT_CONTENT_NAMES[c] ?? []])),
	contentOrder: CONTENT_ORDER,
};
const tablesFile = path.join(root, 'src', 'compiler', 'generated', 'tables.json');
const tablesText = JSON.stringify(tables, null, '\t') + '\n';
if (check) {
	const current = fs.existsSync(tablesFile) ? fs.readFileSync(tablesFile, 'utf8') : '';
	if (current !== tablesText) {
		stale = true;
		console.error('stale: src/compiler/generated/tables.json (run: npm run gen)');
	}
} else {
	fs.mkdirSync(path.dirname(tablesFile), { recursive: true });
	fs.writeFileSync(tablesFile, tablesText, 'utf8');
	console.log('wrote src/compiler/generated/tables.json');
}

const summary = `${KEYWORD_LIST.length} keywords, ${INSTRUCTION_LIST.length} instructions, ` +
	`${RUNTIME_BUILTIN_FUNCTIONS.length} builtins + ${COMPILE_TIME_FUNCTIONS.length} intrinsics, ` +
	`${CONTENT_CATEGORIES.map(c => (DEFAULT_CONTENT_NAMES[c] ?? []).length).join('/')} item/liquid/unit/block ids`;
console.log(summary);

if (stale) process.exit(1);
