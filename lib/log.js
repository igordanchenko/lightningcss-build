import { relative } from "node:path";

import pc from "picocolors";

import { formatDiagnostic } from "./errors.js";

/** How every message spells a path: relative to `cwd`, `.` for cwd itself. */
export function displayPath(cwd, path) {
  return relative(cwd, path) || ".";
}

export function createLogger({ cwd = process.cwd(), silent = false, version }) {
  const rel = (p) => displayPath(cwd, p);

  const out = (line) => {
    if (!silent) process.stdout.write(`${line}\n`);
  };

  const err = (line) => {
    process.stderr.write(`${line}\n`);
  };

  return {
    header(mode, inputDir) {
      const verb = mode === "watch" ? "watching" : "building";
      out(`${pc.bold(`lightningcss-build v${version}`)} ${pc.dim(`${verb} ${rel(inputDir)}...`)}`);
    },
    // A successful build: the ✓ line, then the build's lightningcss warnings.
    // Warnings go to stderr, so --silent keeps them, and never fail the build.
    built(src, dst, durationMs, warnings = []) {
      out(`${pc.green("✓")} ${rel(src)} → ${rel(dst)} ${pc.dim(`(${Math.round(durationMs)}ms)`)}`);
      for (const warning of warnings) err(`${pc.yellow("⚠")} ${formatDiagnostic(src, warning, rel)}`);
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
      const body =
        builtCount < total
          ? `built ${builtCount} of ${total} ${noun} in ${Math.round(durationMs)}ms`
          : `built ${total} ${noun} in ${Math.round(durationMs)}ms`;
      out(pc.dim(body));
    },
    error(entry, e) {
      err(`${pc.red("✗")} ${formatDiagnostic(entry, e, rel)}`);
    },
  };
}
