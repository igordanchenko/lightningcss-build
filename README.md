<div align="center">

<img alt="" src=".github/assets/logo.webp" width="180" height="180" />

# lightningcss-build

[![Package](https://img.shields.io/npm/v/lightningcss-build.svg?color=blue)](https://www.npmjs.com/package/lightningcss-build)
[![Node](https://img.shields.io/node/v/lightningcss-build.svg?color=blue)](https://www.npmjs.com/package/lightningcss-build)
[![CI](https://img.shields.io/github/actions/workflow/status/igordanchenko/lightningcss-build/release.yml?branch=main&label=CI&color=blue)](https://github.com/igordanchenko/lightningcss-build/actions/workflows/release.yml)
[![License](https://img.shields.io/npm/l/lightningcss-build.svg?color=blue)](https://github.com/igordanchenko/lightningcss-build/blob/main/LICENSE)

An opinionated CSS bundler for libraries, built on the
[`lightningcss`](https://lightningcss.dev/) Node API.

</div>

## Overview

`lightningcss-build` adds the three things `lightningcss-cli` does not support —
**glob entry patterns**, **watch mode**, and **preserving your source layout in
the output** — on top of always-bundle, always-minify, and
always-target-browserslist defaults. One command replaces ad hoc combinations of
`lightningcss`, `npm-run-all`, and custom watcher scripts.

It always:

- Minifies the output.
- Bundles `@import`s into each entry.
- Targets the project's
  [`browserslist`](https://github.com/browserslist/browserslist) config (or
  browserslist's defaults if none is present).
- Preserves source directory structure in the output.
- Expands glob patterns consistently across shells (macOS, Linux, and Windows),
  so quoting your patterns behaves the same everywhere.

In watch mode, it rebuilds only the entries affected by a change — editing a
shared `@import` partial rebuilds only the entries that import it.

## Install

```sh
npm install --save-dev lightningcss-build
```

Requires **Node 22+**.

## Usage

```sh
lightningcss-build [options] [entries...]
```

Each entry is a file path or a glob pattern (resolved relative to the current
working directory). If no entries are specified, it defaults to
`<input-dir>/*.css` — top-level `.css` files in the source root, which is a
common case for libraries.

| Option                   | Default | Description               |
| ------------------------ | ------- | ------------------------- |
| `-i, --input-dir <dir>`  | `src`   | Source root               |
| `-o, --output-dir <dir>` | `dist`  | Output directory          |
| `-w, --watch`            | —       | Rebuild on file changes   |
| `-s, --silent`           | —       | Suppress non-error output |
| `-v, --version`          | —       | Show version              |
| `-h, --help`             | —       | Show help                 |

Every resolved entry must live under `--input-dir` — anything outside is a hard
error. Output mirrors the layout beneath it: each entry (or each file matched by
an entry glob) produces its own file at
`<output-dir>/<relative-path-from-input-dir>`.

Every entry argument must resolve to something: a glob that matches no files, or
a file path that doesn't exist or isn't a file, is a usage error (exit `2`).

An argument that names an existing file is used as-is, even if its name contains
glob characters (e.g. `app/(marketing)/page.css`); anything else is treated as a
glob.

Exclusion patterns (`!pattern`) are not supported and exit `2`. Write a glob
that skips the files instead — `"src/**/[!_]*.css"` builds everything except
`_`-prefixed partials. Extglobs such as `"!(_*).css"` are ordinary patterns and
work.

Globs skip the output directory, so `-i . "**/*.css"` doesn't pick up the
previous build's output. Entries can't live in `node_modules` or `.git` folders
inside the input directory: globs skip them, and naming a file there is a usage
error. To build CSS from a package, `@import` it from one of your entries. Other
folders are not skipped: with `-i .`, scope your globs to your source folders
(`"src/**/*.css"`) rather than `"**/*.css"`, which would also build stylesheets
in folders such as `coverage/` or `storybook-static/`.

The input directory must not be the output directory or sit inside it, and no
entry may live inside the output directory, so outputs can't overwrite entries
or be picked up as entries by the next build.

These checks compare paths as written: they don't follow symlinks or ignore
letter case. Two spellings of the same folder are not detected and not supported
— for example `-i src -o Src` on a case-insensitive file system, an output
directory that is a symlink to (or into) the input directory, or the reverse.
Symlinks _inside_ the output directory are not supported either: outputs are
written straight through them, so a link pointing back into the sources would
overwrite them. A symlinked entry is built under its own path, not its target's.

Entries are never combined — `N` entries resolve to `N` outputs. Bundling refers
to inlining each entry's `@import`s into that entry's output, not to merging
entries with each other.

Files reached only via `@import` (not listed as entries) are inlined into the
importer and never emitted as standalone outputs. A file that is both listed as
an entry _and_ `@import`ed by another entry is emitted standalone _and_ inlined
into its importer.

## Examples

**Default.** Top-level stylesheets in `src/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build"
  }
}
```

→ each `src/*.css` writes to `dist/`.

**Glob over a tree.** Multiple stylesheets in a nested source tree:

```json
{
  "scripts": {
    "build:css": "lightningcss-build \"src/**/*.css\""
  }
}
```

→ writes one output per matched file, preserving the directory layout.

> **Quote your globs.** Without quotes, some shells expand globs themselves (and
> inconsistently — `sh` does not understand `**`). Quoting delegates expansion
> to `lightningcss-build`, which behaves identically across macOS, Linux, and
> Windows.

**Custom input and output directories.** Stylesheets under `styles/`, output to
`build/css/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build -i styles -o build/css \"styles/**/*.css\""
  }
}
```

→ `styles/index.css` writes to `build/css/index.css`;\
`styles/components/button.css` writes to `build/css/components/button.css`.

**Excluding partials.** Build every stylesheet in the tree except `_`-prefixed
partials:

```json
{
  "scripts": {
    "build:css": "lightningcss-build \"src/**/[!_]*.css\""
  }
}
```

**Multiple source roots.** Component styles under `components/` and themes under
`themes/`, output to `dist/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build -i . \"components/*.css\" \"themes/*.css\""
  }
}
```

→ `components/button.css` writes to `dist/components/button.css`;\
`themes/dark.css` writes to `dist/themes/dark.css`.

**Watch mode.** Re-run on change, scoped to the affected entries:

```json
{
  "scripts": {
    "watch:css": "lightningcss-build -w \"src/**/*.css\""
  }
}
```

`Ctrl+C` (SIGINT) or `SIGTERM` shuts the watcher down cleanly.

Only files under `--input-dir` are watched, excluding the output directory and
`node_modules` / `.git` folders inside it. `@import`s may still reference files
outside the watched set — e.g. a package's CSS under `node_modules` — and they
are bundled normally, but changes to them do not trigger a rebuild, and a
missing import there that appears later (e.g. after `npm install`) is not picked
up. Re-save the importing entry, or restart, to pick them up.

On a case-insensitive file system (the macOS and Windows default), an `@import`
whose letter case differs from the file name — `@import "Theme.css"` for
`theme.css` — builds fine, but changes to that file don't trigger a rebuild of
the importer. Match the file name's case in your `@import`s.

The set of entries is fixed at startup. Creating a new file that matches an
entry glob does not add it to the watch set; restart `lightningcss-build` to
pick up new entries. Deleting an entry removes its output; recreating the same
file later (e.g. via `git checkout`) re-registers it and rebuilds.

## Browserslist

Browserslist targets come from your project's `browserslist` config. The tool
looks in the standard locations, in the usual order of precedence:

1. `browserslist` field in `package.json`
2. `.browserslistrc`
3. Browserslist's built-in `defaults`
   (`> 0.5%, last 2 versions, Firefox ESR, not dead`)

Example `package.json`:

```json
{
  "browserslist": ["> 0.25%", "last 2 versions", "not dead"]
}
```

The config is looked up from the current working directory and its parents, not
from `--input-dir`. In a monorepo, run the command from the package's folder
(e.g. through the package's own npm script) so the package's config applies;
running it from the repo root with `-i packages/foo/src` uses the root's config.
Targets are resolved once at startup, so in watch mode a config change takes
effect only after a restart.

There is no `--targets` flag. If you need a different query per build, set the
`BROWSERSLIST` env var inline or switch configs with `BROWSERSLIST_ENV`.

## Exit codes

| Code | Meaning                                                             |
| ---- | ------------------------------------------------------------------- |
| `0`  | Build succeeded                                                     |
| `1`  | Build error (parse error, missing `@import`, etc.)                  |
| `2`  | Usage error (unmatched glob, missing entry, bad dirs, unknown flag) |

In watch mode, build errors stay scoped to the failing entry — previous good
outputs are preserved, the watcher keeps running, and the error is logged as
`file:line:col`.

## Non-goals

- **Not a `lightningcss-cli` replacement for generic use cases.** The opinions
  (always bundle, always minify, always respect Browserslist, and always
  preserve structure) cannot be turned off.
- **Not a CSS Modules / custom-media / custom-syntax configurator.** If you need
  those `lightningcss` features, use `lightningcss-cli` or the API directly.
- **Not a config-file tool.** All options are passed via CLI `argv` or resolved
  from standard project files.
- **Not a general bundler.** No JS, no assets, no CSS Modules JSON, no HMR.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
