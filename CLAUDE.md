# CLAUDE.md

## Commands

- `npm test` — run the vitest suite (`vitest run`)
- `npx vitest run test/build.test.js` — run a single test file
- `npx vitest run -t "name substring"` — run tests by name
- `npm run lint` — oxlint (defaults: `correctness` as errors, oxc/unicorn/vitest
  plugins)

Husky + lint-staged run `oxlint --fix` and `oxfmt` on commit; commitlint
enforces Conventional Commits; semantic-release uses the `conventionalcommits`
preset.

- **Don't add `oxfmt --check` to CI.** Formatting is enforced only by the
  pre-commit hook; an oxfmt bump can change output and fail CI on unchanged
  files.
- **Don't add `NPM_TOKEN`.** Publishing uses npm OIDC Trusted Publishing via
  `id-token: write` in `release.yml`.

Requires Node 22+ (`parseArgs` defaults, top-level await).

## Architecture

A CLI around lightningcss' `bundleAsync` with fixed defaults (bundle, minify,
browserslist targets, preserve layout). No config file — everything comes from
`argv` and standard project files.

- `bin/cli.js` — parses `argv`, owns `SIGINT`/`SIGTERM` → `AbortController`,
  calls `build()` or lazy-imports `watch()`.
- `lib/prepare.js` — shared startup for build and watch: validates dirs,
  resolves targets, expands entries.
- `lib/resolve.js` — entry expansion and location checks.
- `lib/build.js#buildEntry` — the single build primitive; its `resolver.read`
  hook records each entry's dependencies. Reused by watch.
- `lib/imports.js` — the `resolver.resolve` hook: `@import`s stay relative (CSS
  semantics); `npm:pkg/file.css` walks up `node_modules` from the importing
  file, paths as written. A bare `npm:pkg` is a reserved error.
- `lib/watch.js` — chokidar watcher and incremental rebuilds.
- `lib/log.js` — all console output for both modes.

**The comments in `lib/resolve.js` and `lib/watch.js` are authoritative.** Read
them before editing those files; they explain the invariants below.

Signatures across `build` / `watch` / `prepare` / logger take arguments in this
order: inputs (patterns, inputDir, outputDir) → `cwd` → `silent` → `version` →
`signal`.

### Invariants

- **Exit codes are documented: `0` success, `1` build error, `2` usage error.**
  Throw usage-style problems via `usageError()` (`lib/errors.js`), never bare
  errors.
- **Compare paths as written** (`path.resolve()` spellings). Never add
  `realpath` or case folding — an earlier realpath design caused endless edge
  cases. Aliases of the input/output dirs are unsupported by design.
- Every entry argument must contribute an entry; anything unmatched or invalid
  is a `usageError`, never a warning.
- A `!pattern` exclusion is a `usageError`, kept reserved so it can be added
  later without a breaking change.
- `exclusionReason()` is the one rule for where entries can't live. Don't
  re-encode it elsewhere.
- Globs (the default included) skip `_`-prefixed files via `isPartial()`; only
  the file name counts, and a literal path to a partial builds it. This is a
  glob filter, not an `exclusionReason`.
- Limitations documented in the README (symlinks inside `outputDir`, unwatched
  external `@import`s, overwritten partials, new files needing a restart) are
  deliberate — don't add guards for them.
- Watch rebuilds only affected entries (the entry itself + entries depending on
  the path). Don't shortcut to "rebuild everything".
- Don't reintroduce `process.once` signal handlers inside `watch()`; shutdown
  comes through the `signal` from `bin/cli.js`.
- A file listed as an entry and also `@import`-ed is both emitted and inlined;
  tests pin this.
- `--silent` suppresses stdout but keeps `✗` errors on stderr.

## Testing

Tests spawn the real CLI (`bin/cli.js`) in a temp dir (`test/helpers.js`) to
exercise `argv`, exit codes, and stderr. Only for races that can't be driven
from outside, mock chokidar and call `watch()` directly
(`test/watch-shutdown.test.js`, `test/watch-startup.test.js`) — never rely on
timing. In watch tests use `startWatcher(...).waitFor(predicate)`, not `sleep`.
`createTmp` runs temp dirs through `realpath` because macOS `/tmp` is a symlink.

CI covers Linux, macOS, and Windows. The SIGINT exit-code test is skipped on
Windows (no catchable signal from `child.kill`).

## Cross-platform paths

On Windows, libraries disagree on separators. Convert at the boundary:

- `path.resolve()` / `path.relative()` — native separators; the canonical form
  for state keys, dir comparisons, and logging.
- `tinyglobby` — forward slashes in patterns (`\` escapes) and in results.
  `lib/resolve.js` normalizes incoming patterns and `path.resolve()`s every
  match.
- `chokidar` — native separators, so they match `path.resolve()` keys.
