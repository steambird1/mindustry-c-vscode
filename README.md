# Mindustry-C

Language support for **Mindustry-C**, the C dialect that compiles to Mindustry
Logic (`mlog`).

- **Diagnostics while you type**, from the compiler's own semantic analysis —
  parse and analyse only, debounced, on a worker thread so a compiler crash
  cannot take the editor with it. Each finding carries its compiler code, full
  range, related locations and any insertion fix the compiler already knows.
- **Navigation**: go to definition and declaration (function prototypes and
  forward declarations), find references, rename symbol, hover, signature help,
  completion.
- **Documentation**: hover, completion and signature help show the comment
  block directly above a declaration, including comments that live in included
  headers.
- **Quick fixes** for the dialect's own mistakes, such as declaring a missing
  processor block (`message1`) at file scope.
- **Semantic highlighting** on top of the grammar: functions, parameters, locals,
  struct fields, custom types and macro uses are coloured from the analyser
  rather than guessed from text.
- **A compile button** in the editor title bar. The `mlog` opens in a read-only
  preview and can be copied to the clipboard; nothing is ever written to disk.
- **Syntax highlighting generated from the compiler's own token tables**, so it
  follows the dialect rather than generic C.
- **C characters and Mindustry strings kept apart**: `string_t` is a real type
  in highlighting and completion, `char`/`const char*` render the way the
  compiler sees them, and `char *p = "hi"` offers a quick fix (read-only view,
  `string_t`, a `char[]` copy, or `string_view` via `sv_of_string`). The
  compiler's headers ship with the extension, so `#include <string.h>` resolves
  out of the box.
- **Modern C declarations indexed**: `enum`, `typedef struct`, struct/union
  forward declarations, function prototypes, block-scope types and bitfields
  complete and navigate; `printf`, `assert`, `stdbool.h` and `stdio.h` come
  from the compiler's own headers.
- **C99 additions**: designated initializers, compound literals, `restrict`,
  `_Static_assert`/`static_assert` and the C99 compatibility headers are
  highlighted and analysed the way the compiler accepts them.
- **Shared memory**: mark a configured block as `shared`, place objects with
  `shared T data[...]`, and store portable pointers with `shared T *p` or
  `shared T *shared slot`. The configuration panel edits each block's role and
  stable id; the build result carries the cross-program layout hash.
- **Cross-program layout checks**: compare two `.mlgc` programs against the same
  configuration, see both hashes and every shared object that moved, and copy
  the hash for `#pragma shared_layout("...")`.
- **`= noinit`**: skip all startup initialization for an object, as the compiler
  accepts it (`int buf[64] = noinit;`).

## Hello, World

```c
auto device message1;   // a block linked to the processor

int main(void) {
    print("Hello, World!");
    printflush(message1);
}
```

`message1` is a processor block, not a keyword: like `cell1` or `switch1` it has
to be declared before it can be used. Leaving that line out is an ordinary
`Undeclared identifier 'message1'` error, not a compiler fault.

Without a block to flush to, this is enough:

```c
int main(void) {
    print("Hello, World!");
}
```

## Trying it

### From source, with F5

Open this folder in VS Code and press **F5**. A second window — an Extension
Development Host — opens with the extension running; open any `.mlgc` file
there.

After changing the source, run `npm run build` (or leave `npm run watch`
running) and press **Ctrl+R** / **Cmd+R** in the Development Host to reload it.

### As an installed extension

```sh
npm install
npm run build
npx @vscode/vsce package
```

That writes `mindustry-c-vscode-<version>.vsix` next to `package.json` (`*.vsix`
is git-ignored, so the tree stays clean). In VS Code, open the Command Palette,
run **Extensions: Install from VSIX…**, pick the file, and reload when prompted.
To remove it, find *Mindustry-C* on the Extensions page and Uninstall.

## Commands

All under the **Mindustry C** category:

| Command | What it does |
| --- | --- |
| Compile to Mindustry Logic | Build the current file and open the preview. |
| Compile and Copy Output | Build and put the result on the clipboard. |
| Cancel Compilation | Stop the build in progress. |
| Show Compiled Output | Reopen the preview for the last build. |
| Copy Compiled Output | Copy the output of the last build. |
| Compare Shared Layout with Another Program | Compile a second `.mlgc` with the same configuration and compare the shared-memory ABI. |
| Show Shared Layout | Open the last build's shared blocks and objects. |
| Copy Shared Layout Hash | Copy the 16-digit hash for `#pragma shared_layout`. |
| Open Configuration File | Open the configuration file currently in effect. |
| Configure Target and Memory | Edit target version and memory blocks. |
| Reload Mindustry-C Compiler | Re-read the compiler after it changed on disk. |

*Compile to Mindustry Logic* and *Configure Target and Memory* also appear as
buttons in the editor title bar for `.mlgc` files.

## Configuration

Two JSON files, both named `mlgc.json`, merged with the workspace one on top:

| File | Scope |
| --- | --- |
| `~/.mindustry-c/mlgc.json` | User-level defaults |
| `.vscode/mlgc.json` | This project, overriding the above |

Both are validated against `schemas/mlgc.schema.json`. Editing either changes
the raw file for that scope; *Configure Target and Memory* is the guided way to
do it. Settings that govern the extension itself — debounce window, large-file
warning, preview behaviour — are ordinary VS Code settings under **Mindustry-C**.

Each memory block has a `role`: `private` (the default) for the stack,
temporaries and ordinary globals, or `shared` for `shared` objects and shared
pointer slots. A shared block also has an optional `stableId`, its
program-level identity across processors; leaving it empty assigns one in
declaration order. Two programs that share a segment must use the same shared
blocks, in the same order, with the same sizes and stable ids. Keep at least one
private block: private and shared allocations use independent cursors and never
spill into each other's blocks.

`#include` searches the including file's directory, then the active
configuration's `includePaths`, then the headers that ship with the extension
(`<extension>/out/include`). `#include <string.h>` and `#include "merui.h"`
therefore work without pointing at a compiler checkout; a project header of the
same name still wins.

## Development

```sh
npm run check      # typecheck, grammar freshness, tests, golden output, patch neutrality
npm run build      # the five bundles that make up the extension
npm run gen        # regenerate the TextMate grammar from the compiler's tables
npm run sync:compiler   # pull the compiler, re-apply the patches (see docs)
```

How this talks to the compiler, what was patched to make that possible, and the
known rough edges are all in [docs/COMPILER-INTEGRATION.md](docs/COMPILER-INTEGRATION.md).

## License

MIT. The extension bundles the Mindustry-C compiler, which is MIT as well. See
[LICENSE](LICENSE).
