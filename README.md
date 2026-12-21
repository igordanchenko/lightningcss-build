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
**glob entry patterns**, **watch mode**, and **output that mirrors your source
layout**. One command replaces ad hoc combinations of `lightningcss`,
`npm-run-all`, and custom watcher scripts.

Every build:

- minifies the output
- inlines each entry's `@import`s into that entry's output
- targets the project's
  [Browserslist](https://github.com/browserslist/browserslist) config (or
  Browserslist's defaults if there is none)
- mirrors the source directory structure in the output directory
- expands glob patterns itself, so quoted patterns behave the same in every
  shell on macOS, Linux, and Windows
- skips `_`-prefixed partials when expanding globs

In watch mode, it rebuilds only the entries a change affects — editing a shared
`@import` partial rebuilds only the entries that import it.

## Install

```sh
npm install -D lightningcss-build
```

Requires **Node 22+**.

## Usage

```sh
lightningcss-build [options] [entries...]
```

| Option                   | Default | Description               |
| ------------------------ | ------- | ------------------------- |
| `-i, --input-dir <dir>`  | `src`   | Source root               |
| `-o, --output-dir <dir>` | `dist`  | Output directory          |
| `-w, --watch`            | —       | Rebuild on file changes   |
| `-s, --silent`           | —       | Suppress non-error output |
| `-v, --version`          | —       | Show version              |
| `-h, --help`             | —       | Show help                 |

Each entry is a file path or a glob pattern, resolved relative to the current
working directory. With no entries, it builds `<input-dir>/*.css` — the
top-level `.css` files in the source root, a common layout for libraries. Globs,
the default included, skip `_`-prefixed partials (see
[Entries vs. partials](#entries-vs-partials)).

Each entry (or each file an entry glob matches) produces its own output at
`<output-dir>/<path-relative-to-input-dir>`. See
[Entries and outputs](#entries-and-outputs) for the full rules.

> **Quote your globs.** Without quotes, some shells expand globs themselves, and
> inconsistently — `sh` does not understand `**`. A shell-expanded glob also
> arrives as a list of file paths, so `_`-prefixed partials in it are built.
> Quoting hands expansion to `lightningcss-build`, which behaves identically on
> macOS, Linux, and Windows.

## Examples

**Default.** Top-level stylesheets in `src/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build"
  }
}
```

→ each `src/*.css` file is written to `dist/`.

**Glob over a tree.** Stylesheets throughout a nested source tree:

```json
{
  "scripts": {
    "build:css": "lightningcss-build \"src/**/*.css\""
  }
}
```

→ one output per matched file, preserving the directory layout. `_`-prefixed
partials such as `src/components/_tokens.css` are skipped.

**Custom input and output directories.** Stylesheets under `styles/`, written to
`build/css/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build -i styles -o build/css \"styles/**/*.css\""
  }
}
```

→ `styles/index.css` is written to `build/css/index.css`;\
`styles/components/button.css` is written to `build/css/components/button.css`.

**Multiple source roots.** Component styles under `components/` and themes under
`themes/`, written to `dist/`:

```json
{
  "scripts": {
    "build:css": "lightningcss-build -i . \"components/*.css\" \"themes/*.css\""
  }
}
```

→ `components/button.css` is written to `dist/components/button.css`;\
`themes/dark.css` is written to `dist/themes/dark.css`.

**Watch mode.** Rebuild on change, scoped to the affected entries:

```json
{
  "scripts": {
    "watch:css": "lightningcss-build -w \"src/**/*.css\""
  }
}
```

See [Watch mode](#watch-mode) for details.

## Entries and outputs

### Entries vs. partials

Entries are never combined: `N` entries produce `N` outputs. "Bundling" means
inlining each entry's `@import`s into that entry's output, not merging entries
with each other.

A file reached only via `@import` (not listed as an entry) is a partial: it is
inlined into its importer and never written on its own. A file that is both an
entry _and_ `@import`ed by another entry is written on its own _and_ inlined
into its importer.

Globs never match files whose name starts with `_` (the Sass convention), so
`"src/**/*.css"` builds every stylesheet except `_tokens.css`-style partials.
Only the file name counts: files inside a `_`-prefixed folder still match. To
build a `_`-prefixed file anyway, name its path directly
(`lightningcss-build src/_theme.css`).

### Resolving entry arguments

- An argument that names an existing file is used as-is, even if its name
  contains glob characters (e.g. `app/(marketing)/page.css`). Anything else is
  treated as a glob.
- Every argument must resolve to something. A glob that matches no files, or a
  file path that doesn't exist or isn't a file, is a usage error (exit `2`).
- A glob that matches only `_`-prefixed partials counts as matching nothing.
- Exclusion patterns (`!pattern`) are not supported and exit `2`. Write a glob
  that matches only the files you want instead. Extglobs such as
  `"!(print).css"` are ordinary patterns and work.

### Where entries can live

- Every entry must live under `--input-dir`; anything outside it is a usage
  error.
- No entry may live inside the output directory, and the input directory must
  not be the output directory or sit inside it. This keeps outputs from
  overwriting entries or being picked up as entries by the next build. Globs
  skip the output directory, so `-i . "**/*.css"` doesn't pick up the previous
  build's output.
- Entries can't live in `node_modules` or `.git` folders inside the input
  directory: globs skip them, and naming a file there is a usage error. To build
  CSS from a package, `@import` it from one of your entries (see
  [Importing package CSS](#importing-package-css)).

No other folders are skipped. With `-i .`, scope your globs to your source
folders (`"src/**/*.css"`) rather than `"**/*.css"`, which would also build
stylesheets in folders such as `coverage/` or `storybook-static/`.

These rules cover entries, not partials. A partial can still live inside the
output directory and be `@import`ed from outside it, and nothing stops an output
from being written over it — for example, with `-i . -o dist`, an entry
`theme.css` that imports `dist/theme.css` overwrites its own import. Keep
partials out of the output directory.

### Importing package CSS

`@import` paths resolve relative to the importing file, as in CSS itself, so
`@import "pkg/theme.css"` looks for `pkg/theme.css` next to the importing file.
To import a file from an installed package, prefix it with `npm:`:

```css
@import "npm:pkg/dist/theme.css";
@import "npm:@scope/pkg/theme.css";
```

The package is looked up the way Node looks up packages: in the nearest
`node_modules` folder, starting next to the importing file and moving up. The
rest of the specifier is a file path inside the package folder; the package's
`exports` map is not consulted. A bare `npm:pkg`, without a file, is an error.

`npm:` is a convenience for your own stylesheets, not a standard: don't expect
packages to use it in their CSS, and don't use it in CSS you publish.

Remote imports such as `@import url("https://…")` are not supported and fail the
build.

### Symlinks and letter case

These checks compare paths as written: they don't follow symlinks or ignore
letter case. Two spellings of the same folder are neither detected nor supported
— for example, `-i src -o Src` on a case-insensitive file system, or an output
directory that is a symlink to (or into) the input directory, or the reverse.

Symlinks _inside_ the output directory are not supported either: outputs are
written straight through them, so a link pointing back into the sources would
overwrite them. A symlinked entry is built under its own path, not its target's.

## Watch mode

With `-w`, the initial build is followed by rebuilds on every change, limited to
the affected entries: the changed file itself if it is an entry, plus every
entry that imports it. `Ctrl+C` (SIGINT) or `SIGTERM` shuts the watcher down
cleanly.

Build errors stay scoped to the failing entry: its previous output is preserved,
the watcher keeps running, and the error is logged as `file:line:col`.

### What is watched

Only files under `--input-dir` are watched, excluding the output directory and
any `node_modules` or `.git` folders inside it. `@import`s may still reference
files outside the watched set — e.g. a package's CSS under `node_modules` — and
those are bundled normally, but changes to them don't trigger a rebuild, and a
missing import there that appears later (e.g. after `npm install`) isn't picked
up. Re-save the importing entry, or restart, to pick them up.

On a case-insensitive file system (the macOS and Windows default), an `@import`
whose letter case differs from the file name — `@import "Theme.css"` for
`theme.css` — builds fine, but changes to that file don't trigger a rebuild of
the importer. Match the file name's case in your `@import`s.

### The entry set

The set of entries is fixed at startup. Creating a new file that matches an
entry glob does not add it; restart `lightningcss-build` to pick up new entries.
Deleting an entry removes its output; recreating the same file later (e.g. via
`git checkout`) re-registers it and rebuilds it.

## Browserslist

Targets come from your project's Browserslist config, found the way Browserslist
itself finds it (see
[Config File](https://github.com/browserslist/browserslist#config-file) in its
docs). Without a config, Browserslist's defaults apply.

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

There is no `--targets` flag. To use a different query for a particular build,
set the `BROWSERSLIST` environment variable inline, or select a config section
with `BROWSERSLIST_ENV` (see
[Environment Variables](https://github.com/browserslist/browserslist#environment-variables)).

## Exit codes

| Code | Meaning                                                                                               |
| ---- | ----------------------------------------------------------------------------------------------------- |
| `0`  | Build succeeded                                                                                       |
| `1`  | Build error (parse error, missing `@import`, etc.)                                                    |
| `2`  | Usage error (unmatched glob, missing entry, invalid directory, bad flag, invalid Browserslist config) |

Warnings from `lightningcss` (such as an unrecognized pseudo-class) are printed
to stderr as `⚠ entry: message at file:line:col`, also with `--silent`, and
don't change the exit code.

In watch mode, build errors don't stop the watcher (see
[Watch mode](#watch-mode)); a clean shutdown exits `0`.

## Non-goals

- **Not a `lightningcss-cli` replacement for general use.** The opinions (always
  bundle, always minify, always respect Browserslist, always preserve the
  layout) cannot be turned off.
- **Not a CSS Modules / custom media / custom syntax configurator.** If you need
  those `lightningcss` features, use `lightningcss-cli` or the API directly.
- **Not a config-file tool.** All options come from CLI arguments or standard
  project files.
- **Not a general bundler.** No JS, no assets, no CSS Modules JSON, no HMR.

## License

MIT © 2026 [Igor Danchenko](https://github.com/igordanchenko)
