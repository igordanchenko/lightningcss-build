import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { convertPathToPattern, glob, isDynamicPattern } from "tinyglobby";

import { usageError } from "./errors.js";
import { displayPath } from "./log.js";

// Every check in this module compares paths as written (path.resolve()
// spellings) and never resolves symlinks or letter case. Aliases of the input
// or output dir (another letter case on macOS, symlinks between them, Windows
// subst drives) are unsupported and documented as such in the README.

// Folders below inputDir that never hold entries and are never watched.
// Matched only on segments below inputDir, so an inputDir that itself lives
// under node_modules still works. CSS from a package gets in via @import.
const SKIPPED_DIRS = ["node_modules", ".git"];

// On Windows, treat backslashes in patterns as path separators (cmd/PowerShell
// tab completion produces them). tinyglobby treats `\` as an escape character,
// so `src\themes\*.css` would otherwise match nothing — and its escaped `*`
// wouldn't even register as a glob. Not tinyglobby's convertPathToPattern:
// that converts *paths* and would escape intentional `{a,b}` braces.
function normalizePattern(pattern) {
  return sep === "\\" ? pattern.replaceAll("\\", "/") : pattern;
}

// Null only when nothing is there. Any other failure (EACCES, ELOOP, …) is
// rethrown, so a path that can't be checked isn't reported as missing.
export async function statOrNull(path) {
  try {
    return await stat(path);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

// tinyglobby's default `expandDirectories: true` appends `/**` to any pattern
// not ending in `*`, so `src/*.css` would also match `src/vendor.css/x.css`
// and `src/{a,b}` every file inside those folders.
const GLOB_OPTIONS = { absolute: true, onlyFiles: true, expandDirectories: false };

// `!(…)` is an extglob ("anything except"), a positive pattern. Any other
// leading `!` would be an exclusion, which 2.0 doesn't support — rejected
// rather than read as a path, so it can be added later without a break.
function isNegation(pattern) {
  return pattern.startsWith("!") && !pattern.startsWith("!(");
}

// A `_`-prefixed file is a partial (the Sass convention). Only the file name
// counts, so a `_`-prefixed folder's files still match. Not an
// exclusionReason: a partial can be an entry, it just isn't globbed as one.
function isPartial(path) {
  return basename(path).startsWith("_");
}

const PARTIALS_HINT = " (globs skip _-prefixed partials; name a partial's path to build it)";

/**
 * Globs `pattern` and drops partials. Matches come back resolve()d:
 * tinyglobby returns forward slashes even on Windows, and every entry must
 * use the platform separator to match inputDir, state-map keys and logger
 * output. `skippedPartials` feeds the "no files matched" hint.
 */
async function globEntries(pattern, options) {
  const matches = (await glob(pattern, { ...GLOB_OPTIONS, ...options })).map((match) => resolve(match));
  const entries = matches.filter((match) => !isPartial(match));
  return { entries, skippedPartials: entries.length < matches.length };
}

/**
 * True when `path` is `dir` itself or lives beneath it. path.relative()
 * ignores letter case on Windows, so this does too.
 */
function isInside(dir, path) {
  const rel = relative(dir, path);
  // A cross-drive relative() on Windows comes back absolute.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function validateDirs(inputDir, outputDir, cwd) {
  const show = (path) => displayPath(cwd, path);
  const info = await statOrNull(inputDir);
  if (!info) throw usageError(`input dir '${show(inputDir)}' does not exist`);
  if (!info.isDirectory()) throw usageError(`input dir '${show(inputDir)}' is not a directory`);

  // An input dir inside (or equal to) the output dir would let outputs
  // overwrite sources and let the next build pick outputs up as entries.
  if (isInside(outputDir, inputDir)) {
    throw usageError(
      relative(outputDir, inputDir) === ""
        ? `input dir and output dir must differ ('${show(inputDir)}')`
        : `input dir '${show(inputDir)}' must not be inside output dir '${show(outputDir)}'`,
    );
  }

  // A missing output dir is fine (builds create it), but a file in its place
  // or along its path would fail every entry's write the same way. The
  // nearest existing ancestor decides: a path through a file fails stat()
  // with ENOTDIR on POSIX but ENOENT on Windows.
  for (let dir = outputDir; ; dir = dirname(dir)) {
    const info = await statOrNull(dir);
    if (info) {
      if (!info.isDirectory()) throw usageError(`output dir '${show(outputDir)}' is not a directory`);
      break;
    }
    if (dirname(dir) === dir) break;
  }
}

/**
 * Why `path` can never be an entry, or null if it can. The reason completes
 * "entry '…' is …". Shared by glob filtering, literal entries, and the
 * watcher's `ignored` option.
 */
export function exclusionReason(path, inputDir, outputDir, cwd) {
  // It would be overwritten by — or feed — the build's own output.
  if (isInside(outputDir, path)) return `inside output dir '${displayPath(cwd, outputDir)}'`;
  if (
    isInside(inputDir, path) &&
    relative(inputDir, path)
      .split(sep)
      .some((s) => SKIPPED_DIRS.includes(s))
  ) {
    return `inside a ${SKIPPED_DIRS.join(" or ")} folder — @import it from an entry instead`;
  }
  return null;
}

function assertUnderInputDir(entry, inputDir, cwd, label = displayPath(cwd, entry)) {
  // The round trip rejects a differently cased spelling on Windows (where
  // relative() ignores case): outputs would land fine, but watch mode's state
  // keys must match chokidar's inputDir-prefixed event paths exactly.
  if (!isInside(inputDir, entry) || resolve(inputDir, relative(inputDir, entry)) !== entry) {
    throw usageError(`entry '${label}' is not under input dir '${displayPath(cwd, inputDir)}'`);
  }
}

/**
 * Expands entry arguments into absolute entry paths.
 *
 * - An argument that names an existing path is used as-is, even if it contains
 *   glob syntax (`app/(marketing)/page.css`); anything else is a glob.
 * - `!pattern` exclusions are a usage error (`!(…)` extglobs are fine). No
 *   arguments at all means the default `<inputDir>/*.css`.
 * - Globs, the default included, skip `_`-prefixed partials (see isPartial);
 *   a literal path to one is built.
 * - Every argument must contribute at least one entry: an unmatched glob, or a
 *   literal path that is missing, not a file, or excluded (see
 *   exclusionReason), is a usage error. Glob matches that are excluded are
 *   skipped. Any entry outside `inputDir` is a usage error.
 */
export async function resolveEntries({ patterns, inputDir, outputDir, cwd = process.cwd() }) {
  if (patterns.length === 0) {
    // Globbed from inside inputDir rather than by prefixing its path, so glob
    // syntax in the dir name (`app(v2)`) stays literal. Files directly in
    // inputDir can't be excluded: validateDirs keeps outputDir from being
    // inputDir or one of its ancestors.
    const { entries, skippedPartials } = await globEntries("*.css", { cwd: inputDir });
    if (entries.length === 0) {
      const hint = skippedPartials ? PARTIALS_HINT : "";
      throw usageError(`no files matched '${join(displayPath(cwd, inputDir), "*.css")}'${hint}`);
    }
    return entries.toSorted();
  }

  const negation = patterns.find(isNegation);
  if (negation) {
    throw usageError(
      `'${negation}': exclusion patterns are not supported — use a glob that matches only the files you want, e.g. 'src/themes/*.css'`,
    );
  }

  // These only prune the walk; exclusionReason decides. A `**` in an ignore
  // pattern can't cross dot-folders under `dot: false`, so a pattern that
  // names one (`.storybook/**/*.css`) still walks its node_modules.
  const ignore = [
    `${convertPathToPattern(outputDir)}/**`,
    ...SKIPPED_DIRS.map((dir) => `${convertPathToPattern(inputDir)}/**/${dir}/**`),
  ];

  const entries = new Set();
  const unmatched = [];
  let partialsHint = false;

  for (const raw of patterns) {
    const pattern = normalizePattern(raw);
    const path = resolve(cwd, raw);
    // Existence decides, not escaping: escapes can't survive Windows backslash
    // normalization, and shell-expanded paths arrive unescaped.
    const info = await statOrNull(path);
    if (info || !isDynamicPattern(pattern)) {
      if (!info) throw usageError(`entry '${raw}' does not exist`);
      if (!info.isFile()) throw usageError(`entry '${raw}' is not a file`);
      assertUnderInputDir(path, inputDir, cwd, raw);
      const reason = exclusionReason(path, inputDir, outputDir, cwd);
      if (reason) throw usageError(`entry '${raw}' is ${reason}`);
      entries.add(path);
      continue;
    }

    const { entries: candidates, skippedPartials } = await globEntries(pattern, { cwd, ignore });
    let matched = false;
    for (const entry of candidates) {
      if (exclusionReason(entry, inputDir, outputDir, cwd)) continue;
      assertUnderInputDir(entry, inputDir, cwd);
      entries.add(entry);
      matched = true;
    }
    if (!matched) {
      unmatched.push(raw);
      partialsHint ||= skippedPartials;
    }
  }

  if (unmatched.length > 0) {
    const hint = partialsHint ? PARTIALS_HINT : "";
    throw usageError(`no files matched ${unmatched.map((p) => `'${p}'`).join(", ")}${hint}`);
  }

  return [...entries].toSorted();
}
