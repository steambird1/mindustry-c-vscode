# Compiler integration

The extension does **not** link against the compiler's internals. Everything it
needs goes through one adapter, [`src/compiler/bridge.ts`](../src/compiler/bridge.ts),
and the adapter only uses symbols the compiler actually exports today. The
compiler is young and its internals move around, so the rule is:

> If a fact about the compiler is not exported, either feature-detect it at
> runtime or patch the compiler — and write the patch down.

This file is the record. It lists the public surface the extension relies on,
the two patches applied on top, the AST quirks that had to be bridged, and what
the adapter does when a patch is missing (they are all optional at runtime).

## Patches

| Patch | File | Adds | Why |
| --- | --- | --- | --- |
| `0001-expose-prepare-and-analyze.patch` | `mindc.js` | `Compiler#prepare()`, `Compiler#analyze()` | The only fast way to get diagnostics. A full `compile()` runs the optimiser, whose fixed-point loop costs **36 s on a ~100 KB file**; `analyze()` stops after semantic analysis (≈130 ms on the same file). |
| `0002-injectable-include-resolver.patch` | `mindcLexer.js` | `new Lexer(src, macros, suppress, params, { includeResolver, filename })` | `handleInclude()` is hardcoded to `fetch('/include/…')` / `import('/include/…')`, which only works behind the dev web server. The resolver lets the extension read includes from disk and hands back the include graph. |

Apply or revert them from a checkout of the compiler repository:

```sh
cd compiler
git apply ../patches/0001-expose-prepare-and-analyze.patch
git apply ../patches/0002-injectable-include-resolver.patch

git apply -R ../patches/0001-expose-prepare-and-analyze.patch   # revert
```

Both are verified **behaviour-neutral**: with them applied, every file in
`compiler/testers/*.c` and in the positive regression suite
`compiler/testers/unit_tests/check/*.c` produces byte-identical output,
diagnostics and warnings compared to a compiler with them reverted.
`npm run patches:verify` proves that on each run rather than trusting a review
of the diff, and `npm run test:golden` pins the fingerprints.

### Updating the compiler

`compiler/` is a clone of the compiler repository, and the patches are
working-tree changes, so a compiler update means: fetch, reset, re-apply.

```sh
node scripts/sync-compiler.mjs --dry-run   # fetch, show what is new, change nothing
node scripts/sync-compiler.mjs             # sync + apply every patches/*.patch
node scripts/sync-compiler.mjs --check     # ... and the code checks
node scripts/sync-compiler.mjs --package   # ... check, bump patch, build the vsix
node scripts/sync-compiler.mjs --package --accept-golden
                                           # ... re-record the golden output too
```

The upstream defaults to `../mindustry-c` — the checkout the compiler is
developed in, which is usually ahead of this clone's `origin`, so it is fetched
by path rather than from the remote. Override it with `--upstream <path>` or
`MINDC_UPSTREAM`, and the branch with `--branch`.

`--check` runs `npm run check:code` first (typecheck, `gen:check`, the test
suite, `patches:verify`) and then `npm run test:golden`. The split matters: the
code checks are hard failures, while a golden difference is usually just
upstream changing code generation. If they pass and the golden does not, the
patches are already proven neutral, and the script says so instead of making
you guess which of five things broke.

The script stops rather than guessing when something needs a judgement:

| Failure | What to do |
| --- | --- |
| a patch no longer applies | the compiler moved the code it touches; re-port the patch and run the script again |
| `gen:check` | the tables changed: `npm run gen`, review the diff, commit it |
| `test` | the AST contract moved: fix `src/compiler/symbols.ts` or `analysis.ts` |
| `patches:verify` | the patches are no longer neutral: re-port them |
| `test:golden` | the output changed: review it with `npm run test:golden -- --explain`, then `npm run test:golden:update` |

`--accept-golden` is the explicit opt-in for the last row. It re-records
`test/golden/compile.json` and continues, so `--package --accept-golden` can
finish a release in one command. It is deliberately not the default: the golden
file pins the exact instruction stream, and accepting a change without looking
throws away the only record of what moved.

`npm run test:golden -- --explain` writes the old and new mlog for every
changed tester to `out/golden-diff/` and prints a unified diff. The old side is
compiled from the revision recorded in the golden file, in a temporary
worktree, so it does not rely on the compiler checkout still containing it.

`npm run test:golden:update` refuses to drop a tester that was recorded and no
longer compiles, because that is a regression and re-recording would erase the
evidence. `--force-drop` acknowledges a deliberate removal; say why in the
commit message.

Before the reset it saves whatever the checkout had uncommitted to
`out/compiler-wip/<timestamp>.diff`. Normally that is just the patches, which
are reproducible; it matters only if someone hand-edited the compiler there.

`--package --bump none` rebuilds at the current version instead of bumping.

### 0001 in detail

`compile()` was one long method: tokenise → read pragmas → build the phase
config → rebuild the phases → parse → analyse → optimise → generate. The patch
lifts the first four steps into `prepare()` verbatim (same indentation, no
reformatting, so the diff stays reviewable) and adds `analyze()`, which is
`prepare()` + parse + analyse and returns the **analysed AST** or `null` when
there are errors. `compile()` begins with the compiler's own invalid-memory
early return, then `await this.prepare();`, and is otherwise untouched.

The upstream constructor now validates the memory configuration and only
constructs a `CodeGenerator` when it is valid. `prepare()` renews the phases, so
it repeats that rule: an invalid configuration leaves `codeGenerator` null
instead of throwing out of `analyze()`. `compile()` never reaches that state
because it returns the validation diagnostics first.

`analyze()` deliberately returns the AST even when `ok` is false: a user is
mid-edit most of the time, and a broken file still has to offer completion and
go-to-definition. When the parser reported errors it still runs the semantic
pass over the incomplete AST, because symbols, `scope` and `dataType` are what
the editor's index is built from; without that pass every completion item shows
the type as `?`. That recovery pass's own errors are muted (the analyser would
otherwise add cascading "undeclared" noise on top of the real parse error) and
an exception leaves the parse-only AST in place. The diagnostics returned are
exactly the ones the parser raised.

### 0002 in detail

`Lexer` takes an optional fifth argument. When `includeResolver` is a function,
`handleInclude()` delegates to it and never touches `fetch`; the resolver
returns either `{ text, path }` (a source file, tokenised recursively with the
same resolver and the child's own `filename`) or `{ extension }` (a `.js`
compiler extension that the host already loaded). With no resolver the old HTTP
path is used unchanged, so `main.html` keeps working.

The child lexer inherits the parent's options (`...this.lexerOptions`) as well
as the resolver, so an include is read under the same `legacy_char_string` mode
as the file that pulled it in.

Tokens coming from an include carry `location.filename`, which is what lets the
extension follow includes at all.

The text an include resolves to is the editor's buffer when it has that file
open, and the file on disk otherwise. Every open document is handed to the
workers as `uri -> text`; the map is passed at spawn and pushed again whenever
it changes (`KnownDocumentsMessage`), so a header edited but not saved still
resolves, and a thread that has been alive for a while cannot keep reading the
copy it started with. Headers are synced because the extension's document
selector includes `**/*.h` and `**/*.hpp` — VS Code gives them language `c`, so
selecting by `mlgc` alone would never show the server their buffers. The server
never analyses a header; it only reads it.

## Public surface the extension uses

```js
import { Compiler }              from './mindc.js';             // compile(), prepare(), analyze()
import { MemoryBlock }           from './mindcGeneratorBase.js' // new MemoryBlock(name, size, { role, stableId })
import { AttributeClass }        from './mindcBase.js';         // config.get/setAttribute
import { Lexer, TokenType, KEYWORDS, SPECIAL_INSTRUCTIONS, OPERATORS, PUNCTUATORS }
                                  from './mindcLexer.js';       // grammar + completion data
import { CONTENT_ORDER, DEFAULT_CONTENT_IDS, DEFAULT_CONTENT_NAMES }
                                  from './mindcContent.js';     // @constant completion + colours
import { compareSharedLayouts, describeSharedLayout }
                                  from './mindcSharedLayout.js' // cross-program ABI checks
```

Result shapes the adapter relies on:

| Value | Shape |
| --- | --- |
| `compile()` | `{ success, code, layout \| null, errors, warnings, fatalError? }` |
| `analyze()` | `{ ast \| null, ok, errors, warnings, fatalError? }` |
| a layout | `{ version, reserve, blocks[], objects[], hash }` |
| a diagnostic | `{ message, line, column }` — 1-based, `line`/`column` may be absent |
| a token | `{ type, value, raw, location: { line, column, index, filename? } }` |
| `AttributeClass` | `getAttribute(k)`, `setAttribute(k, v)`, `hasAttribute(k)` |

The `Lexer` constructor takes an `options` object (`includeResolver`,
`filename`, `legacyCharString`). The adapter installs the include resolver on the
lexer the `Compiler` constructor already built rather than replacing it: that
lexer holds `__MINDC_TARGET_VERSION__` in its macro table and the
`legacy_char_string` decision. Replacing it silently makes every `#if` over the
target version take the wrong branch, and the bundled `string.h` is gated on
exactly such a test.

## How the compiler is loaded

The compiler is ESM spread over a dozen files with no `package.json` of its own,
so nothing can `import` it directly. `scripts/build.mjs` bundles it with esbuild
into **`out/compiler/mindc.cjs`**, built from a synthetic entry that re-exports
exactly the names the extension uses:

| From | Re-exported |
| --- | --- |
| `mindc.js` | `Compiler`, `CompilerExtensionBase`, `defaultExtensions` |
| `mindcBase.js` | `AttributeClass`, `ASTNodeType` |
| `mindcGeneratorBase.js` | `MemoryBlock`, `MEMORY_RESERVE_SIZE` |
| `mindcLexer.js` | `Lexer`, `TokenType` |
| `mindcSharedLayout.js` | `buildSharedLayout`, `compareSharedLayouts`, `canonicalSharedLayout`, `sharedLayoutHash`, `describeSharedLayout` |

That list is a **contract**. A compiler refactor that renames or drops one of
those exports fails the build of `out/compiler/mindc.cjs` with a named error,
instead of shipping an extension that throws at runtime. Adding a compiler name
means touching exactly two things: that entry, and `CompilerModule` in
`src/compiler/bridge.ts`.

Build scripts and the test runner cannot go through the bundle — it is built out
of the sources they are about to test — so `scripts/lib/load-compiler.mjs`
bundles the compiler to a temporary ESM file, imports it, and deletes it.

## Reading the analyser without depending on it

Language features (hover, go-to-definition, references, rename, completion,
signature help, quick fixes, semantic tokens and the outline) need no compiler
change. After `analyze()`, `SemanticAnalyzer` has already linked every AST node
to a `Scope` and resolved every named node:

```js
const entry = node.scope.lookup(node.name);   // SymbolEntry | null
entry.kind            // 'variable' | 'function' | 'parameter' | 'type'
entry.type            // TypeInfo (or a function signature object)
entry.location        // { line, column, index } of the declaration
```

`src/compiler/symbols.ts` walks the analysed AST once per run and materialises
plain data (`DocumentIndex`), so the server never touches a `Scope` object
directly. If the compiler renames those fields, only that one file changes.

### The AST is not shaped the way an editor wants it

Every row below is a verified property of the compiler's AST, not a guess. Each
one is bridged in `symbols.ts` rather than patched into the compiler, because a
patch costs a review and a rebasing every time the compiler moves. If the
compiler changes one of these, this is the list to re-check.

| What the AST does | Why it is surprising | How it is handled |
| --- | --- | --- |
| A declaration's `location` is the **start of the statement** | `int total(int a)` reports the position of `int`, and a function's `SymbolEntry.location` does the same, so go-to-definition would land on the return type | The name is recovered from the source: for a function, the identifier in front of the parameter list's `(`; otherwise the first whole-word match after the reported position |
| A struct definition's `type` is the bare string `'struct'` / `'union'` | The parser overwrites the node's type with the keyword | `typeDefinitions` is read up front by a dedicated pass, and the generic walk skips it |
| A struct's name is on `name`, not `typeName` | Every *other* node that names a type puts it in `typeName`, so a generic "this node declares a type" rule fires on **every return type** and invents a type called `int` | Only `typeDefinitions` declares types |
| A struct's members are untyped nodes whose `type` is a `TypeSpecifier` **object** | `node.type` is not a string, so any code that reads it as one gets `''` | Members are read from the struct definition, preferring the analyser-resolved member type |
| A `MemberExpression`'s member identifier has `location: null`, no symbol and no `dataType` | The parser does not carry the token into the node at all | The position comes from a bounded scan of the text after the object; the type and declaration come from the struct the object resolved to |
| A pointer's `members` is `[]`, with the real members on `pointerTo` | Reading `.members` alone silently loses every member of a struct reached through a pointer or an array | Types are unwrapped through `pointerTo` before members are read |
| The second and later overloads of a function are renamed `name__ov1` | The user never wrote that, and it must never reach completion or rename | Indexed under the source name, one entry per declaration, each with its own signature |
| A parameter node has a `name` and a `location` but **no `symbol`** | Only the function's `Scope` can resolve it | The walk threads the nearest enclosing `Scope` down and resolves untyped named nodes through it |
| A parameter's `type` is a `TypeSpecifier`, and for `struct point` it holds only `struct` | Rendering the specifier gives `struct p`, losing the struct's name; the resolved `dataType` is not attached to parameters | Signature help reads the declared type from the source between the parameter's location and its name; the specifier is only the fallback for an untitled buffer |
| Every node's `symbol` field is a flat `SymbolEntry` carrying the **same** name and location as the node it was resolved from | A walk that descends into it declares every parameter and variable a second time | `symbol` is never descended into |
| A token produced by macro expansion keeps a placeholder location from the definition (often line 1, column 1) | A reference built from it points at `#define` or the first character of the file, and can paint or rename unrelated text | A reference is kept only when the source at its offset actually spells the token's name |

`DocumentIndex` carries one piece of information the compiler does not have: a
field records the struct that declares it (`SymbolInfo.container`). Without it,
the only way to say that `p.x` is a field of `point` — or to offer `point`'s
members after `p.` — is to read the text in front of the dot.

Two more fields are derived rather than resolved: a local's `owner` (the
function that declares it) and a function's `parameters`. Completion uses
`owner` to leave another function's locals out — the index has no block ranges,
so the function is the finest granularity available — and signature help uses
`parameters` for the names, since `type` alone renders `int(int, int)`.

The type pre-pass also keeps a map of named types. A `TypeSpecifier` node has
no symbol and a typedef is not in the program scope, so a `myint` or
`struct point` use is linked back to its declaration through that map; without
it, a custom type only lit up where it was declared.

`#define` is the lexer's business: macros are expanded before parsing, so a use
has no AST node at all. `DocumentIndex.macros` carries the names the lexer
ended up with, and semantic tokens match their occurrences in code (comments and
literals excluded) to paint them. The expansion tokens themselves are not
trustworthy for positions, which is why a reference is guarded by the source
text at its offset.

Semantic tokens are answered from the current index when there is one. When the
analysis is one keystroke behind, the stale index is used: a prefix/suffix diff
of the analysed and current texts maps each recorded position onto the new text.
A token before the change stays put, one after it moves by the net delta, and
only a token the change runs through — whose name may be half rewritten — is
dropped. Each mapped token is then checked against the current text (the name
must sit there as a whole word). That keeps the colours through an edit instead
of clearing the file for the length of the debounce; the dropped tokens come
back via a refresh once the analysis lands. A document with no index at all
(just opened) gets an empty answer and the same refresh — the client asks
immediately on open and does not ask again on its own, so without it a file
keeps its plain TextMate colours until the next edit or theme change.

### String types

`char` and the native Mindustry string are different types, and the editor has
to keep them apart:

- `string_t` is the one-cell machine string. It is **not** a keyword: the parser
  recognises it by name, in the same list as `device` and `content_t`
  (`const specials = [...]`). `npm run gen` reads that list, so the grammar,
  completion and rename protection follow the compiler instead of a hand copy
  (which had already missed `string_t` and the `*_t` content types).
- `char` is an ordinary one-cell number again. `char*` is a real block+offset
  pointer, and only `const char*` may point at a literal: `char *p = "hi"` is
  refused, with a message naming the alternatives. The extension offers a
  `const char*` view, the one-cell `string_t`, or a `char name[]` copy; when
  `<string.h>` is already included and the target is v150 or newer it also
  offers a `string_view` built with `sv_of_string(...)` (a literal does not
  convert to a view on its own).
- A literal materialised for a `const char*` becomes a hidden `__strlit_N`
  declaration in `ast.globalDeclarations`. The index skips it for free: a
  declaration is only recorded when the source text at its location spells its
  name, and the hidden name appears nowhere.
- `#pragma legacy_char_string` makes the lexer read `char` as `string_t` for a
  migration period. The compiler decides this from the source, so the extension
  does nothing; the options are inherited by included headers too.
- `include/string.h` (`string_view`, `sv_at`, `sv_len`, `sv_print`,
  `concat_to_message`, and the C buffer helpers) ships with the compiler.
  `scripts/build.mjs` copies `include/` to `out/include`, and the extension
  appends that directory after the user's `includePaths`, so
  `#include <string.h>` resolves in an installed extension while a project
  header of the same name still wins.

### Documentation comments

Comments are not in the AST, so the index reads them from the source text at the
declaration's **statement** position (a declarator's own location is its name;
its parent declaration carries the statement start, and a member's type
specifier marks the start of the member). The parser reports a declaration at
its type keyword, not at a leading qualifier, so `const int w` and
`static int f` are walked back over the declaration words (`const`, `static`,
`unsigned`, `struct`, …) before the comment is looked for. A comment attaches
when only whitespace — at most one blank line — separates it from the
declaration:

- consecutive `//`, `///` or `//!` lines;
- `/* ... */` and `/** ... */`, with the leading `*` of each line stripped.

The cleaned Markdown is stored as `SymbolInfo.doc` (and
`StructInfo.members[].doc`), so hover works from the index without keeping
header texts in the server. Text of included files — including unsaved editor
buffers — is already part of the run's `sources`. A function's documentation is
preferred from its **prototype**, which is where a header normally carries it;
the definition's own comment is the fallback. Lookups are cached per
`path:offset`, and scanning is capped at 4 KB per declaration.

Hover shows the comment between the signature and "Declared in…"; completion
items carry it as `documentation`, and signature help carries it as
`SignatureInformation.documentation`.

### Checking these claims against the compiler

Every row in that table came from running the compiler, not from reading it. The
tool for doing that again is `scripts/probe.mjs`, which bundles one `.mts` file
with esbuild — TypeScript types and all — and runs it, so a probe can import the
extension's own modules instead of re-deriving them:

```sh
node scripts/probe.mjs probe.mts
```

`probe.mts` is a scratch file and is not committed. A minimal one:

```ts
import { inspect } from 'node:util';
import { analyze, makeMemoryBlocks } from './src/compiler/bridge';

const run = await analyze({
	source: 'struct point { int x; }; int main() { point p; p.x = 1; return 0; }',
	target: {
		targetVersion: 154.3,
		memoryBlocks: makeMemoryBlocks([{ name: 'cell1', size: 64 }]),
		includePaths: [],
	},
	filePath: '/project/main.mlgc',
	readFile: () => null,
});
console.log(
	inspect(run.ast, {
		depth: 12,
		// `parent` closes the tree into a cycle, so `JSON.stringify` throws on
		// it, and `scope` is a live object with methods on it. Neither is worth
		// printing. Drop `depth` to a couple of levels to find one field first.
		filter: key => key !== 'parent' && key !== 'scope',
	})
);
```

When a probe turns a surprise into something the extension handles on purpose,
it is worth keeping as a test in `test/index.test.ts` — the AST facts above are
asserted there, so a compiler refactor that changes one fails the test suite
instead of quietly breaking a feature.

### Pre-existing compiler bugs found along the way

These are the compiler's, not the extension's, and none is worked around
silently:

- **Calling a 3-argument overload when a 2-argument one exists used to crash the
  semantic analyser.** `visitFunctionCall` read a property of `undefined`.
  Patch 0001's `try` caught it, so the run came back `ast: null` with an
  *empty* error list — a file with a mistake in it looked perfectly clean.
  **Fixed upstream in `b3c3a30`**: `preselectOverloadByArity` narrows the
  overload set on argument count before the arguments are visited, and a bounds
  guard covers a call that matches no arity (the first guard alone was not
  enough). This repository carried the same fix in its bundled compiler while
  it was still a local patch; that copy was dropped when the compiler was
  synced. `test/index.test.ts` calls both arities, and an arity that matches
  nothing, so a reintroduction fails there rather than in the editor.
- **A typedef's name is not in the program scope.** `scope.lookup('myint')`
  returns `null` even though `myint` resolves everywhere else, so a typedef's
  type is read out of the text between the `typedef` keyword and the name. This
  is still true for `typedef struct ... point_t`; the alias is recovered from the
  declaration, not the scope.
- **`@`-constants parse as identifiers named after the sigil** (`@copper`), with
  no symbol. They are left out of the index — indexing them unresolved would
  make hover claim a perfectly valid content id is undeclared — and answered from
  the generated tables instead.
- **esbuild warns about the compiler's own source**: a duplicate member
  `raw_replace` in `mindcInstruction.js`, and a duplicate `AssignmentExpression`
  case in `mindcOptimizer.js`. `scripts/build.mjs` collapses these into one
  `note:` line so they do not drown out our own warnings. The duplicate
  `POINTER_TYPE` and `REMOTE` keys that used to be on this list were removed
  upstream.
- **`f(void)` counts as one parameter.** `parseParameter` turns the `void` into
  a `Parameter`, so calling `f()` fails with
  `E_SEMANTIC_ARGUMENT_COUNT: expects 1 arguments`. `main(void)` works only
  because `main` is not called from source. This has been true since the first
  public parser (`52fd9f5`, 2026-08-19) and is not a regression; the index drops
  the unnamed `void` parameter so the editor shows `f()`. Until upstream fixes
  it, write `f()` for user functions.

One regression recorded here was fixed upstream in `6d95d76`: assigning a
struct value to a memory struct-array element (`sts[3] = {222, 333};` or the
C99 `(struct S){...}` form) recursed in `RefPointerRet.set` until the stack
overflowed, and element-to-element assignment copied the reference pair instead
of the contents. `RefPointerRet.set` now copies struct contents via the
generator's `copyStructToPointer`; `test13.c` compiles again and the golden is
back to 67/80.

One gap once recorded here is closed upstream as of `b3c3a30`: `for (int i = 0;
…)` parses and compiles, empty clauses (`for (; t < 3; t++)`) included. Re-checked
against the synced compiler; the extension needed no change for it.

`enum` also left this list in `2e5c2e8`: tags, enumerators and `typedef enum`
work. `2de1372` moved standalone enums into the source-ordered
`typeDefinitions` list (the separate `enumDefinitions` array is gone), and an
enum declared inside a member list is read from that member's type. The old
typedef-name quirk above still applies to the alias.

### Prototypes, enums and typedef structs

The declaration layer changed a lot in `84e6467..a8d820a`, and the index bridges
these quirks rather than patching them into the compiler:

- **Prototypes** are removed from `Program.functions` after analysis, yet a
  prototype can remain reachable in the walk, and the shared `SymbolEntry`
  keeps the first declaration's location — often the prototype. Definitions are
  collected once, every use/reference/rename points at the definition, and a
  prototype that was removed outright (a header declaration) is rebuilt from
  the symbol's location the first time its name is used. That first declaration
  is also stored on the symbol as `declaration`, which is what
  `textDocument/declaration` answers; `path`/`range` stay on the definition.
  A `struct`/`union` forward declaration is linked to the later complete type
  the same way, and the outline lists the type once (the definition).
- **Enums** keep their tag in a `TypeSpecifier` attribute, not in the program
  scope. Since `2de1372` they sit in `typeDefinitions` in source order, so a
  struct declared later can use an earlier tag; an enum declared inside a member
  list (`struct S { enum Color { ... } c; }`) is read from that member's type,
  because `typeDefinitions` is skipped by the walk. Enumerators are ordinary
  `int` constants in the surrounding scope. Both are indexed so completion,
  hover and go-to-definition work, including block-scope enums.
- **`typedef struct`** attaches the body to the typedef node as
  `structDefinition`. An anonymous body gets a synthetic tag
  (`__anon_struct_N`), which is replaced by the alias in rendered types
  (`point_t p`, not `__anon_struct_2 p`); a named tag keeps its own name.
  Member completion uses an entry under the alias.
- **Forward declarations** (`struct later;`) are type symbols without members;
  a pointer to one resolves and hovers, but offers no members until a
  definition is seen.
- **Block-scope types** (`struct`/`typedef`/`enum` inside a function) are
  indexed when the walk reaches them. The index has no block ranges, so two
  types with the same name shadow each other in completion; hover and
  references still use the resolved analyser type.

### Variable length arrays and `shared`

`f2e8921..fd1c6c5` added C99 variable length arrays, VLA typedefs and `[*]`
prototype parameters; `92449a5` added the `shared` address space. The index
follows both without patching the compiler:

- `shared` is a qualifier in front of the type (`shared int *p`), like `const`
  and `remote`, so it is part of the declaration words the documentation
  lookup walks back over. Without it, a comment above a `shared` declaration
  was skipped.
- A parameter's dimension is no longer always a number. A definition keeps its
  runtime bound (`int a[n][4]`), which signature help renders as `[n][4]`
  instead of an empty `[]`. A `[*]` dimension renders as `[*]`, but the
  analyser removes a prototype-only function from the AST, so in practice a
  signature comes from the definition and shows the bound.

### Shared memory blocks and the layout manifest

`fd1c6c5..2cffbef` made `shared` a real address space and turned the
cross-program ABI into a value:

- `MemoryBlock(name, size, { role, stableId })`. `role` is `private` by
  default; only a `shared` block receives a program-level `stableId`, and only a
  shared block can be a landing block for a `shared` pointer. Private and shared
  allocations use independent cursors, so the stack never spills into a shared
  block and vice versa.
- `src/common/types.ts` carries `role` / `stableId` through the configuration.
  `src/config/manager.ts` normalises them and reports the structural mistakes
  the compiler would reject (duplicate names, an invalid id, a private block
  with an id, duplicate shared ids). The compiler remains the authority; the
  panel uses the same rules so a bad wiring is visible before a build.
- `scripts/lib/compiler-build.mjs` re-exports `compareSharedLayouts` and
  `describeSharedLayout` from `mindcSharedLayout.js`. `bridge.ts` wraps the
  comparison as `compareLayouts()` and falls back to comparing hashes if an
  older compiler lacks the module.
- `compile()` returns `layout`: the shared blocks in declaration order and every
  shared object in allocation order, plus a 16-hex hash over the canonical
  manifest. It is `null` when generation failed, and only a full compile
  produces one — `analyze()` has no layout.
- `#pragma shared_layout("hash")` pins the ABI in the source. A stale hash is
  `E_SHARED_LAYOUT`; because the compiler reports it without a source position,
  the build output and the comparison report are where the actual and expected
  hashes are read. `#pragma checkShared` is a runtime capacity check and needs
  no extension support beyond passing the generated code through.
- Two programs are compared with the **same active configuration**. Each is
  compiled from its own path, so `#include` starts in its own directory. The
  build worker does both compiles in one request and returns both manifests and
  the compiler's `compareSharedLayouts()` result; the extension host only
  formats the report. Per-file memory annotations (the CLI's `// MEMORY:`) are
  not read by the extension.

### Structured diagnostics

`mindcDiagnostics.js` gives every compiler stage one shape:

```js
{
  severity, stage, code, message,
  range: { start: { line, column, index? }, end: { line, column, index? } },
  line, column, endLine, endColumn,   // legacy start, 1-based
  related?, hints?, fix?, details?
}
```

`src/compiler/diagnostics.ts` normalises it — start/end positions, `code`,
`stage`, related locations and the insertion `fix` all keep their owning file —
and still attributes the file from the token stream, because diagnostics do not
carry a filename. The server maps the result to LSP: the whole range, the
diagnostic `code`, `relatedInformation`, hints appended to the message, and the
compiler's insertion fix into `Diagnostic.data`. A code action applies that fix
without re-analysing.

### Known limitation: which file a diagnostic belongs to

A diagnostic's `line`/`column` is relative to the file the error was raised in,
but the diagnostic does not say which file that is — only tokens carry
`location.filename`. The structured fields (`range`, `code`, `stage`, `related`,
`hints`, `fix`) do not change that. `src/compiler/diagnostics.ts` therefore
attributes a diagnostic by matching its start position against the token stream,
which is exact when the error is on a token and approximate otherwise. An error
inside a header can end up reported against the `#include` line of the including
file. Doing this properly means the compiler putting the file on the diagnostic,
which would be a third patch; it is worth doing if diagnostic attribution in
headers becomes a problem.

## Crash containment

The analysis worker snapshots the compiler on every request, so an analyser
crash can only ever affect the worker; the supervisor respawns it. Builds run in
a separate worker, exactly one at a time, and are cancelled by terminating that
worker.

Both workers are started with `resourceLimits` (512 MB old generation; see
`src/compiler/workerLimits.ts`). A JavaScript heap OOM is fatal to a whole
process when it happens in an unconstrained worker thread; with the limit, V8
terminates only the worker with `ERR_WORKER_OUT_OF_MEMORY`. The supervisor sees
that through its normal `error` path, reports it, and starts a fresh thread on
the next request. A loop that keeps running without allocating is still not
detected (no watchdog), but a runaway compiler now costs the worker, not the
editor.

The compiler has no cancellation hook and the optimiser is synchronous, so a
cancel message would only be read after the run it was meant to stop. The
compiler's own browser UI terminates its worker for the same reason
(`compileWorker.terminate()`). The host clears its worker reference before
terminating and checks that reference in the exit handler, so a deliberate stop
is not reported as a crash, and the next build starts a fresh thread.

A **hang** is not a crash. If the analyser never returns — a synchronous loop in
the compiler, for example — the analysis worker stays alive and the supervisor
never hears back: the in-flight request stays pending, later requests queue
behind the blocked thread, and completion/hover keep answering from the last
index. There is no analysis watchdog, so only reloading the window (or the
extension) terminates the thread. A timeout would have to terminate and respawn
the worker, because a loop inside it cannot be interrupted from outside; it is
deliberately not implemented yet.

What the user sees when a run dies is less obvious than it looks, because a
crash is not an error: patch 0001 catches it and returns a run with
`fatalError` set, no AST, and often no diagnostics at all. Left alone, that run
would *clear* the previous one's squiggles, and a file with a mistake in it
would read as clean. So the server treats a dead run as a finding of its own —
one diagnostic at the top of the file, saying the file has not been checked —
with the full stack in the `Mindustry-C` output channel, where all of it fits.

Three ways a run dies, all reaching the server as `fatal`:

| Where it died | `fatal` | `index` |
| --- | --- | --- |
| The compiler throws inside `analyze()` (caught by patch 0001) | full stack | present, `internalError` = first line |
| The worker throws around the compiler | full stack | `null` |
| The worker thread dies (supervisor `fail()`) | message | `null`, already carrying its own diagnostic |

The server reads `response.fatal ?? response.index?.internalError` and does not
add a second diagnostic when the one already present says the same thing, so a
dead thread still produces exactly one message. `test/analysis.test.ts` pins
both spellings: if either stops being written, the diagnostic that stands in for
a whole run's worth of findings disappears and the file looks clean again.

### Stale results

A result is published only if it is still the newest request for its document.
An edit invalidates the in-flight request immediately, even though the request
that will carry the new text is still inside the debounce window; without that,
a slow run started before the edit could finish while the timer was waiting and
be shown as current. The same rule applies when a request is lost to a dead
thread: only requests still considered current are failed, so a superseded one
does not add a "stopped unexpectedly" finding to a file the user has already
moved past.

The analyser cannot be interrupted. The compiler has no cancellation hook and
the worker handles requests one at a time, so a new request waits behind a
running one. What this guarantees is that the result eventually shown describes
the newest text, not that the wait is short.

## Build-time extraction

`npm run gen` reads the compiler directly (no bundling needed) and writes:

- `syntaxes/mlgc.tmLanguage.json` — keyword, instruction, operator, type and
  `@content` rules generated from `KEYWORDS`, `SPECIAL_INSTRUCTIONS`,
  `OPERATORS`, `PUNCTUATORS`, `CONTENT_ORDER` and `DEFAULT_CONTENT_IDS`, plus
  the parser's `specials` list for types that are not keywords (`string_t`,
  `device`, `content_t`, `item_t`, …);
- `src/compiler/generated/tables.json` — the same tables in a shape the
  extension can import, including builtin signatures rendered from
  `SemanticAnalyzer#initializeBuiltinFunctions` (`returnType`, `parameters`,
  `hasVarArgs`).

`npm run gen:check` fails if either is stale, so the grammar in the repository
always matches the compiler it ships with. The compiler stays the single source
of truth for its vocabulary: a new content id, special type or builtin shows up
in the grammar and in completion after `npm run gen` with no hand-editing.
`noinit`, added in `3c72576`, arrived this way; it needed no hand-written rule.

Compile-time intrinsics (`sizeof`, `lenof`, `widthof`, `array`) are not in
`initializeBuiltinFunctions`: the semantic pass recognises them by name in
`foldCompileTimeFunction()` / `consumeArrayDirective()`, before ordinary call
resolution. `gen-grammar.mjs` extracts those names from the compiler source too,
so they enter the same completion, grammar and signature-help tables; only their
signatures are written by hand. `lenof` was the visible casualty of the earlier
split — it was not a keyword, so it had no hint at all. The mlog grammar keeps
the runtime builtin list alone, because these intrinsics never reach generated
mlog.

`scripts/build.mjs` also copies the compiler's `include/` directory to
`out/include`, which is what makes `#include <string.h>` resolve in an installed
extension. The directory is searched after the user's `includePaths`, so a
project's own header of the same name wins. `stdio.h`, `assert.h` and
`stdbool.h` arrive the same way; `printf` and `assert` are in the analyser's
builtin table, so `npm run gen` puts them into completion, hover and signature
help along with the vocabulary they belong to.

The golden harness (`scripts/compile-hashes.mjs`) reads the compiler's own
`// MEMORY:` annotations and, for shared-memory testers without one, uses the
upstream suite's default set (two private blocks and one shared block). Without
that, a shared test would compile against a private-only `cell1` and fail for a
reason that belongs to the harness rather than to the extension.
