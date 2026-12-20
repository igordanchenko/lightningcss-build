#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HELP = `Usage: lightningcss-build [options] [entries...]

Arguments:
  [entries...]             Entry files or glob patterns (default: <input-dir>/*.css)

Options:
  -i, --input-dir <dir>    Source root; output mirrors its layout (default: src)
  -o, --output-dir <dir>   Output directory (default: dist)
  -w, --watch              Rebuild on file changes
  -s, --silent             Suppress non-error output
  -v, --version            Show version
  -h, --help               Show help
`;

/** @returns {Promise<number>} exit code */
async function main() {
  let values;
  let positionals;

  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        "input-dir": { type: "string", short: "i", default: "src" },
        "output-dir": { type: "string", short: "o", default: "dist" },
        watch: { type: "boolean", short: "w", default: false },
        silent: { type: "boolean", short: "s", default: false },
        version: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`);
    return 2;
  }

  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), "../package.json");
  const { version } = JSON.parse(await readFile(pkgPath, "utf8"));

  if (values.version) {
    process.stdout.write(`${version}\n`);
    return 0;
  }

  const options = {
    // Empty means the default <input-dir>/*.css, which resolveEntries globs.
    patterns: positionals,
    inputDir: resolve(values["input-dir"]),
    outputDir: resolve(values["output-dir"]),
    silent: values.silent,
    version,
  };

  if (values.watch) {
    // Own signal handling here, not inside watch(). Listeners attach before
    // watch() runs any awaits, so aborts during prepare() or the initial
    // rebuild pass are absorbed into the AbortController and exit cleanly
    // instead of hitting Node's default signal-kill.
    const controller = new AbortController();
    process.once("SIGINT", () => controller.abort());
    process.once("SIGTERM", () => controller.abort());
    const { watch } = await import("../lib/watch.js");
    return await watch({ ...options, signal: controller.signal });
  }
  // Loaded only now, like watch.js: lightningcss loads its native binary on
  // import, and a broken install (a missing platform package) must not take
  // --help and --version down with it.
  const { build } = await import("../lib/build.js");
  return await build(options);
}

// A pipe consumer that exits early (e.g. `... | head`) closes the read end;
// without a handler the resulting async EPIPE becomes an uncaught exception
// that overrides the exit code.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err) => {
    if (err.code !== "EPIPE") throw err;
  });
}

// Per-entry build errors never reach this catch: they are logged as ✗ lines
// and turned into main()'s return code. What does is a usage error, a failure
// before any entry was built, or an unexpected rejection (e.g. a missing or
// corrupt package.json during the version lookup), so it gets the same prefix
// as bad flags. Funnel it through the same flush-and-exit path below instead
// of letting an unhandled rejection kill the process and skip the flush.
let code;
try {
  code = await main();
} catch (err) {
  code = err?.code === 2 ? 2 : 1;
  process.stderr.write(`error: ${err?.message ?? err}\n`);
}

// Flush queued stream writes, then exit hard. process.exit() alone truncates
// piped output; plain exitCode + natural loop drain preserves it but leaves
// the exit hostage to any handle still open, such as a timer or file watcher
// that a dependency doesn't release on close(). The write callbacks fire once
// each stream's buffer has drained — or immediately if the stream already
// errored — so this gets both.
let pendingFlushes = 2;
function exitWhenFlushed() {
  if (--pendingFlushes === 0) process.exit(code);
}
process.stdout.write("", exitWhenFlushed);
process.stderr.write("", exitWhenFlushed);
