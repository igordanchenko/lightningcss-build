import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { bundleAsync } from "lightningcss";

import { resolveImport } from "./imports.js";
import { createLogger } from "./log.js";
import { prepare } from "./prepare.js";

export async function build({ patterns, inputDir, outputDir, cwd = process.cwd(), silent = false, version }) {
  const log = createLogger({ silent, cwd, version });

  const { entries, targets } = await prepare({ patterns, inputDir, outputDir, cwd });

  log.header("build", inputDir);

  const start = performance.now();
  // allSettled so one failing entry doesn't cancel the others. No concurrency
  // limiter: with a custom resolver, bundleAsync runs each bundle on
  // lightningcss's own native thread pool (sized to the CPU count) and calls
  // back into JS only for reads, so real parallelism is already bounded no
  // matter how many promises we queue.
  const results = await Promise.allSettled(entries.map((entry) => buildEntry({ entry, inputDir, outputDir, targets })));
  const totalMs = performance.now() - start;

  let builtCount = 0;
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].status === "fulfilled") {
      builtCount += 1;
      const { outputPath, durationMs, warnings } = results[i].value;
      log.built(entries[i], outputPath, durationMs, warnings);
    } else {
      log.error(entries[i], results[i].reason);
    }
  }

  log.summary(builtCount, results.length, totalMs);

  return builtCount < results.length ? 1 : 0;
}

/** Where an entry's output goes: its path below inputDir, mirrored into outputDir. */
export function outputPathFor(entry, inputDir, outputDir) {
  return resolve(outputDir, relative(inputDir, entry));
}

export async function buildEntry({ entry, inputDir, outputDir, targets }) {
  // Every file lightningcss reads flows through this resolver — we piggyback on
  // it to capture the per-entry dep graph that watch mode needs for rebuilds.
  const dependencies = new Set();
  // Timed from lightningcss's first read (the entry itself), not from the
  // call: with many entries, a call spends most of its wall time queued for a
  // native thread, which would show every entry as slow as the whole batch.
  let start;
  const resolver = {
    resolve: resolveImport,
    async read(filePath) {
      start ??= performance.now();
      dependencies.add(resolve(filePath));
      // lightningcss keeps a leading BOM as text. In a partial bundled after
      // other rules it lands mid-output and joins the next selector, so that
      // rule silently never matches.
      return (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
    },
  };
  // The entry reaches the resolver too — drop it so the dep list is imports
  // only. Success and failure paths must report the same list (watch mode's
  // rebuild bookkeeping relies on it), so both go through this helper.
  const listDependencies = () => [...dependencies].filter((dep) => dep !== entry);

  try {
    const { code, warnings } = await bundleAsync({
      filename: entry,
      minify: true,
      targets,
      resolver,
    });
    // Bundling only: writes queue on libuv's small thread pool behind every
    // other entry's write, so timing them would bring the queueing back.
    const durationMs = performance.now() - start;

    const outputPath = outputPathFor(entry, inputDir, outputDir);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, code);

    return {
      entry,
      outputPath,
      dependencies: listDependencies(),
      warnings,
      durationMs,
    };
  } catch (error) {
    // Surface whatever lightningcss did read before failing so watch mode can
    // wire those files into the dep graph of a failed entry. This covers the
    // write path too: a bundle that succeeded but couldn't be written (EACCES,
    // ENOTDIR) still knows its full dep list, and losing it would leave the
    // entry watching nothing once the user fixes the output dir.
    error.dependencies = listDependencies();
    throw error;
  }
}
