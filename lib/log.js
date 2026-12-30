import { relative } from "node:path";

import pc from "picocolors";

import { formatDiagnostic } from "./errors.js";

/** How every message spells a path: relative to `cwd`, `.` for cwd itself. */
export function displayPath(cwd, path) {
  return relative(cwd, path) || ".";
}

function formatDuration(durationMs) {
  const ms = Math.round(durationMs);
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatSize(size) {
  return `${(size / 1000).toFixed(2)} kB`;
}

export function createLogger({ cwd = process.cwd(), silent = false, version }) {
  const rel = (p) => displayPath(cwd, p);

  const out = (line) => {
    if (!silent) process.stdout.write(`${line}\n`);
  };

  const err = (line) => {
    process.stderr.write(`${line}\n`);
  };

  const error = (entry, e) => {
    err(`${pc.red("✗")} ${formatDiagnostic(entry, e, rel)}`);
  };

  // lightningcss warnings go to stderr, so --silent keeps them, and never fail
  // the build.
  const warnings = (record) => {
    for (const warning of record.warnings) {
      err(`${pc.yellow("⚠")} ${formatDiagnostic(record.entry, warning, rel)}`);
    }
  };

  return {
    header(mode, inputDir) {
      const verb = mode === "watch" ? "watching" : "building";
      out(`${pc.bold(`lightningcss-build v${version}`)} ${pc.dim(`${verb} ${rel(inputDir)}`)}`);
    },
    // One full build: a line per entry, in order, with the sizes aligned.
    // `records` are buildEntry() results, or `{ entry, error }` for a failure.
    // No times: entries build concurrently, so only the total in the summary is
    // meaningful.
    results(records) {
      const built = records.filter((record) => !record.error);
      const nameWidth = Math.max(0, ...built.map(({ outputPath }) => rel(outputPath).length));
      const sizeWidth = Math.max(0, ...built.map(({ size }) => formatSize(size).length));
      for (const record of records) {
        if (record.error) {
          error(record.entry, record.error);
          continue;
        }
        const size = formatSize(record.size).padStart(sizeWidth);
        out(`${pc.green("✓")} ${rel(record.outputPath).padEnd(nameWidth)}  ${pc.dim(size)}`);
        warnings(record);
      }
    },
    // One entry in watch mode, the initial build included. Logged as it finishes,
    // so there is nothing to align with. Only the initial build has a summary, so
    // the time goes here.
    rebuilt(record) {
      const details = `${formatSize(record.size)} (${formatDuration(record.durationMs)})`;
      out(`${pc.green("✓")} ${rel(record.outputPath)}  ${pc.dim(details)}`);
      warnings(record);
    },
    removed(dst) {
      out(`${pc.green("✓")} removed ${rel(dst)}`);
    },
    ready() {
      out(pc.dim("ready"));
    },
    warn(message) {
      err(`${pc.yellow("⚠")} ${message}`);
    },
    summary(builtCount, total, durationMs) {
      const noun = total === 1 ? "file" : "files";
      const count = builtCount < total ? `${builtCount} of ${total}` : total;
      out(pc.dim(`built ${count} ${noun} in ${formatDuration(durationMs)}`));
    },
    error,
  };
}
