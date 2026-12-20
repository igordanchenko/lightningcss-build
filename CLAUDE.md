# CLAUDE.md

## Commands

- `npm test` — run the vitest suite (`vitest run`)
- `npx vitest run test/build.test.js` — run a single test file
- `npx vitest run -t "name substring"` — run tests by name
- `npm run lint` — oxlint (`.oxlintrc.json`: oxlint defaults — the `correctness`
  category as errors with the oxc, unicorn, and vitest plugins)

Husky + lint-staged run `oxlint --fix` and `oxfmt` on commit; commitlint
enforces Conventional Commits. Releases go through semantic-release with the
`conventionalcommits` preset.

Formatting is enforced only by the pre-commit hook — not by `npm run ci` and not
by the CI workflows. Don't add an `oxfmt --check` step to CI: a routine oxfmt
version bump can change formatting output and fail CI on otherwise unchanged
files.

Publishing uses npm **OIDC Trusted Publishing** — the `id-token: write`
permission in `release.yml` is what authorizes the registry, not an `NPM_TOKEN`
secret. Don't add `NPM_TOKEN` to the workflow env.

Requires **Node 22+** (the CLI uses `node:util` `parseArgs` defaults and
top-level await).

## Architecture

This is a CLI wrapping `lightningcss`' `bundleAsync` Node API with opinionated
defaults (always bundle, minify, target browserslist, preserve layout). There is
no config file — everything flows from CLI `argv` and standard project files.

### Flow

`bin/cli.js` parses `argv`, then calls `build()` or lazy-imports `watch()`. Exit
codes are **load-bearing** and externally documented: `0` success, `1` build
error, `2` usage error. The CLI preserves these by inspecting `err.code`;
`lib/errors.js` exposes `usageError(msg)` which tags errors with `code: 2`.
Don't throw bare errors for usage-style problems — use `usageError`.

`lib/prepare.js` is the shared front-end for both one-shot build and watch: it
validates the dirs (`inputDir` must exist and must not be `outputDir` or sit
inside it), resolves browserslist targets, and expands entry patterns (via
`tinyglobby`), checking every resolved entry's location (see below). Both
`build` and `watch` call it once at startup.

Entry resolution rules (`lib/resolve.js`), all load-bearing for 2.0:

- **Paths are compared as written** (`path.resolve()` spellings). Never add
  `realpath` or case folding to these checks. Aliases of the input/output dirs
  (letter case on macOS, symlinks between them, Windows subst drives / short
  names) are documented as unsupported, and a symlinked entry builds under its
  own path. An earlier draft compared real paths; every place that then had to
  translate between real and written spellings (chokidar keys, a symlinked
  `outputDir`, pnpm links in `node_modules`) produced new edge cases. The checks
  catch layout mistakes, not every alias.
- Every argument must contribute an entry: an unmatched glob, or a literal path
  that's missing or not a file, is a `usageError` — never a warning. CI must not
  pass with silently missing outputs. Patterns are globbed one at a time so
  unmatched ones can be named.
- An argument naming an existing path is literal even if it has glob syntax
  (Next.js `(group)` / `[slug]` paths); only otherwise is it a glob. Don't
  switch to requiring escapes: they can't survive Windows backslash
  normalization, and shell-expanded paths arrive unescaped.
- `!pattern` exclusions (but not `!(…)` extglobs, matching tinyglobby's split)
  are a `usageError` — deliberately unsupported in 2.0 and documented;
  `[!_]*.css`-style globs cover the use case. Rejecting them keeps the syntax
  reserved, so adding them later (as `ignore` for each positive glob) isn't
  breaking.
- No arguments → the default `*.css` globbed with `cwd: inputDir`, so glob
  syntax in the dir name (`app(v2)`) stays literal.
- `exclusionReason(path, inputDir, outputDir)` is the one rule for where entries
  can't live: inside `outputDir` (so `-i .` rebuilds don't re-ingest `dist/`),
  or in `SKIPPED_DIRS` (`node_modules`, `.git`) _below `inputDir`_ — anchored
  there, so an `inputDir` inside `node_modules` works. A glob match there is
  skipped, a literal path is a usage error (no "pattern names the folder"
  exemption — package CSS comes in via `@import`), and chokidar's `ignored` uses
  it too. Don't re-encode the rule elsewhere. The glob `ignore` patterns only
  prune the walk (a `**` ignore can't cross dot-folders under `dot: false`);
  `exclusionReason` on each match decides.
- Any entry outside `inputDir` is a usage error. The check also rejects a
  differently cased spelling on Windows (where `relative()` ignores case),
  because watch-state keys must match chokidar's `inputDir`-prefixed paths.
- An output overwriting a _partial_ that lives in `outputDir` but is imported
  from outside it is deliberately left as user error. Output writes get **no**
  symlink checks: symlinks _inside_ `outputDir` are unsupported and documented.

`lib/build.js#buildEntry` is the single build primitive. It calls `bundleAsync`
with a custom `resolver.read` that records every file lightningcss reads into a
`dependencies` set — this is how the per-entry dep graph is captured. The entry
itself is filtered out of `dependencies` before returning. `buildEntry` is
reused by the watcher for rebuilds.

`lib/log.js` is the shared console output surface for both modes. It's a
stateless factory (`createLogger({ cwd, silent, version })`) that emits the
header, per-entry `✓ src → dst (Nms)` lines, `ready`, `removed`, build summary,
and `✗` error lines. Paths passed in are absolute; the logger relativizes them
to `cwd`. Colors come from `picocolors` and auto-off on non-TTY / `NO_COLOR`.
`--silent` suppresses all stdout but keeps `✗` on stderr so CI still surfaces
failures. Function signatures across `build` / `watch` / `prepare` / logger
follow a consistent order: inputs (patterns/inputDir/outputDir) → `cwd` →
`silent` → `version` → `signal`.

### Watch mode (`lib/watch.js`)

The watch implementation has several invariants worth understanding before
editing:

- **State map**: `Map<entryPath, { outputPath, dependencies: Set }>`. Every
  entry has a record, even failed ones (`outputPath` from the last successful
  build, or `null` if there never was one) — this keeps unlink bookkeeping
  consistent. Failed rebuilds merge `error.dependencies` (the files read before
  the failure, including the missing one) into the entry's dep set, so creating
  a missing import triggers the recovery rebuild.
- **Affected-entry computation** on change: the path itself if it's an original
  entry (`entrySet`), plus every entry whose `dependencies` contain it. Do not
  shortcut to "rebuild everything".
- **Entry set is fixed at startup.** New files that match an entry glob are
  ignored; users restart to pick them up. There is no runtime pattern matcher. A
  deleted-then-recreated _original_ entry is the one exception: its state record
  is dropped on unlink, but the path stays in `entrySet` and re-enters the watch
  set on the next add/change event.
- **External deps** (files `@import`-ed from outside `inputDir`) are bundled
  normally but **not watched** — `chokidar` only watches `inputDir`, minus
  `outputDir`, `node_modules`, and `.git` (matched on segments below
  `inputDir`); no entry can live there. That deliberately includes @import
  dependencies inside those folders (a package's CSS in `node_modules` under
  `-i .`): edits there, or a missing import appearing after `npm install`, don't
  trigger a rebuild — the user re-saves the importer. This is documented in the
  README.
- **Debouncing**: chokidar runs without `awaitWriteFinish`. chokidar 6 still
  throttles `change` events per path for 50ms, but replays the newest differing
  change when the window closes (chokidar 5 silently dropped it — the bug behind
  the original "parse error preserves prior output" Linux/Windows CI flake,
  which `awaitWriteFinish` used to work around). Removing it was stress-tested
  across the full CI matrix. Events go through a `pending` Map keyed by path
  (last-event-wins), flushed 30ms after the last event — this coalesces _across
  paths_ (e.g., a saved partial that touches several entries). `flushing` is a
  single-flight lock so concurrent flushes coalesce onto the in-flight one.
- **Unlink semantics**: deleting a tracked entry removes its output file.
  Deleting any file that's a dependency — including a file that is also an entry
  — triggers rebuilds of its importers (lightningcss will then report the
  missing @import).
- **Shutdown**: signal handling lives in `bin/cli.js` — it installs a
  `SIGINT`/`SIGTERM` → `AbortController.abort()` bridge before any async work
  and passes `signal` into `watch()`. The watcher wires the signal's `abort`
  event to "clear the debounce timer, close chokidar, resolve with code 0."
  Don't reintroduce `process.once` inside `watch()`; the CLI-level handlers
  suppress Node's default signal-kill for the whole run, so aborts during
  `prepare()` or the initial rebuild pass also exit cleanly.

### Entries vs. partials

Any file listed (or matched by a glob) in `argv` is an **entry** and produces an
output at `<outputDir>/<relative-from-inputDir>`. Files reached only via
`@import` are inlined into the importer and never emitted standalone. A file can
be both — if it's listed as an entry _and_ imported by another entry, it gets
emitted **and** inlined. The test suite pins this behavior.

### Testing

Tests spawn the real CLI via `child_process.spawn` against `bin/cli.js` in a
temp dir (see `test/helpers.js`). This is intentional — it exercises `argv`
parsing, exit codes, and stderr formatting. The exception is a race or failure
that can't be reproduced from outside the process: then mock chokidar and run
`watch()` directly (`test/watch-shutdown.test.js`, `test/watch-startup.test.js`)
so each step happens in an order the test controls — never rely on timing. Watch
tests use `startWatcher` which exposes a `waitFor(predicate)` on accumulated
stdout/stderr; prefer that over `sleep`. On macOS, temp dirs must be passed
through `realpath` (done in `createTmp`) because `/tmp` is a symlink to
`/private/tmp` and path comparisons would otherwise fail the "not under input
dir" check.

CI runs the full matrix on Linux, macOS, and Windows. The SIGINT exit-code test
is skipped on Windows because `child.kill("SIGINT")` from Node doesn't deliver a
catchable signal there (Windows has no real signals; only `CTRL_C_EVENT` from a
real console reaches Node's `SIGINT` handler).

### Cross-platform path conventions

Three different libraries make different assumptions about path separators on
Windows. Get this wrong and Windows-only failures show up that look like "path X
is not under dir Y" or "glob never matches anything":

- **`path.resolve()` / `path.relative()`** — return native separators
  (backslashes on Windows). This is the canonical form for state-map keys,
  `inputDir` comparisons, logger relativization, and the "not under input dir"
  check.
- **`tinyglobby`** — expects **forward slashes** in patterns (backslash is an
  escape character) and returns absolute paths with forward slashes even on
  Windows. `lib/resolve.js` converts at both boundaries: incoming patterns get
  backslashes normalized to `/` on Windows before glob detection/matching, and
  every glob match runs through `path.resolve()` so downstream code sees one
  consistent separator.
- **`chokidar`** event paths use native separators on Windows, matching
  `path.resolve()` output, so the state map's keys agree without conversion.

If a future feature needs path comparison or matching, decide deliberately which
form it needs and convert at the boundary — don't assume.
