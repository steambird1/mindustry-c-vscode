/*
 * The compiler's own vocabulary, baked in at build time.
 *
 * `tables.json` is written by `npm run gen` from the compiler's tables
 * (KEYWORDS, SPECIAL_INSTRUCTIONS, ...), so this file never drifts from what
 * the compiler accepts. The TextMate grammars are generated from the same data
 * in the same pass, which is why a new content id lights up everywhere at once.
 */
import raw from './generated/tables.json';

export type ContentCategory = 'item' | 'liquid' | 'unit' | 'block';

interface Tables {
	generatedFrom: string;
	keywords: string[];
	instructions: string[];
	builtinFunctions: string[];
	builtinSignatures: Record<string, string>;
	/** `sizeof`, `lenof`, `widthof`, `array` — folded by the semantic pass. */
	compileTimeFunctions: string[];
	processorVariables: string[];
	extraTypes: string[];
	operators: string[];
	punctuators: string[];
	contentNames: Record<ContentCategory, string[]>;
	contentOrder: Record<string, string[]>;
}

export const tables = raw as Tables;

/** Keywords, excluding the `#`-prefixed preprocessor directives. */
export const KEYWORDS: readonly string[] = tables.keywords;

/** `print`, `draw`, `write`, `control`, ... — keywords that emit instructions. */
export const SPECIAL_INSTRUCTIONS: readonly string[] = tables.instructions;

/**
 * Calls a program can make without declaring them: the analyser's runtime
 * builtins (`sin`, `memcpy`, `lookup`, ...) plus the compile-time intrinsics
 * (`sizeof`, `lenof`, `widthof`, `array`).
 */
export const BUILTIN_FUNCTIONS: readonly string[] = tables.builtinFunctions;

/** Cached signature for a builtin, for hover and completion. */
export const BUILTIN_SIGNATURES: Readonly<Record<string, string>> = tables.builtinSignatures;

/**
 * Intrinsics the compiler folds at compile time (`sizeof`, `lenof`,
 * `widthof`, `array`). They share the builtin completion surface but are not
 * runtime functions, so hover names them separately.
 */
export const COMPILE_TIME_FUNCTIONS: readonly string[] = tables.compileTimeFunctions;

export const EXTRA_TYPES: readonly string[] = tables.extraTypes;

export const OPERATORS: readonly string[] = tables.operators;

export const PUNCTUATORS: readonly string[] = tables.punctuators;

/** `@name` constants, grouped by category. */
export const CONTENT_NAMES: Readonly<Record<ContentCategory, readonly string[]>> = tables
	.contentNames as Record<ContentCategory, readonly string[]>;

export const CONTENT_CATEGORIES: readonly ContentCategory[] = ['item', 'liquid', 'unit', 'block'];

/** The processor's own `@variables`, which are not content ids. */
export const PROCESSOR_VARIABLES: readonly string[] = tables.processorVariables;

/** Type keywords, for `storage.type` colouring and completion. */
export const TYPE_KEYWORDS: readonly string[] = [
	'void',
	'char',
	'short',
	'int',
	'long',
	'float',
	'double',
	'signed',
	'unsigned',
	'bool',
	'sizeof',
	'struct',
	'union',
	'enum',
	'const',
	'static',
	'extern',
	'register',
	'volatile',
	'typedef',
	'auto',
	'inline',
	'near',
	...EXTRA_TYPES,
];
