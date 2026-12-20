import { rm, rmdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import chokidar from "chokidar";

import { buildEntry, outputPathFor } from "./build.js";
import { createLogger } from "./log.js";
import { prepare } from "./prepare.js";
import { exclusionReason } from "./resolve.js";

const DEBOUNCE_MS = 30;

export async function watch({ patterns, inputDir, outputDir, cwd = process.cwd(), silent = false, version, signal }) {
  const log = createLogger({ silent, cwd, version });

  const { entries, targets } = await prepare({ patterns, inputDir, outputDir, cwd });
  if (signal?.aborted) return 0;

  log.header("watch", inputDir);

  // Map<entryPath, { dependencies, ok }>. Every entry that has been through a
  // build lives here, whether it succeeded or not; a deleted one drops out.
  // `ok` says whether the latest build succeeded.
  const state = new Map();

  // Returns the entry if its own file is gone, so doFlush can remove it.
  async function rebuild(entry) {
    try {
      const record = await buildEntry({ entry, inputDir, outputDir, targets });
      state.set(entry, {
        dependencies: new Set(record.dependencies),
        ok: true,
      });
      log.built(entry, record.outputPath, record.durationMs, record.warnings);
    } catch (error) {
      // The entry itself was deleted: not a build error. This is the one
      // place deletions are detected, whether an unlink event led here or
      // chokidar reports it later or never (before `ready`). Compared in the
      // resolve() spelling the resolver records dependencies in.
      if (error?.code === "ENOENT" && typeof error.path === "string" && resolve(error.path) === entry) return entry;
      log.error(entry, error);
      // Union the deps read before the failure (including the missing file
      // itself) into whatever we were already watching — creating the missing
      // import then triggers the recovery rebuild. Old deps stay in: a partial
      // read may not have reached every file the entry still imports.
      const existing = state.get(entry);
      state.set(entry, {
        dependencies: new Set([...(existing?.dependencies ?? []), ...(error.dependencies ?? [])]),
        ok: false,
      });
    }
  }

  // The original entry set, fixed at startup. A deleted entry drops out of
  // `state`, but if the same path reappears (git checkout, rename-style editor
  // saves) it re-enters the watch set; files that merely match an entry glob
  // never join it.
  const entrySet = new Set(entries);

  // Only inputDir is watched, minus paths that can never be entries
  // (outputDir, node_modules, .git — with `-i .` they sit inside inputDir, and
  // watching node_modules costs a lot of file handles). @imports may reach
  // outside the watched set (lightningcss still bundles them), but changes
  // there don't trigger rebuilds — re-save the importing entry (see README).
  // No awaitWriteFinish: chokidar 6 replays the newest change suppressed by its
  // per-path throttle, and the debounce below coalesces bursts across paths.
  const watcher = chokidar.watch(inputDir, {
    ignoreInitial: true,
    ignored: (path) => exclusionReason(path, inputDir, outputDir, cwd) !== null,
  });

  // The paths changed since the last flush. The event type doesn't matter:
  // every affected entry is rebuilt, and a deleted one fails that rebuild
  // with ENOENT and is removed. The trailing-edge timer collapses chokidar's
  // editor-save bursts into a single flush. `closing` gates schedule() and
  // doFlush's loop, so once shutdown starts no new events are queued and no
  // new batch begins.
  const pending = new Set();
  let timer = null;
  let closing = false;
  const schedule = (path) => {
    if (closing) return;
    pending.add(path);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, DEBOUNCE_MS);
  };

  // Single-flight lock: concurrent flush() calls coalesce onto the in-flight
  // promise. doFlush drains `pending` in a loop, so events that arrive while
  // a flush is running are picked up before it returns — without that loop,
  // a late event would sit in `pending` until something else woke the
  // scheduler (and could be stranded indefinitely if it's the last event).
  // Errors are caught here so flush() always resolves; callers (the trailing-
  // edge timer and shutdown's await) never have to handle rejections.
  let flushing = null;
  function flush() {
    if (flushing) return flushing;
    flushing = doFlush()
      .catch((e) => log.warn(`flush failed: ${e?.message ?? e}`))
      .finally(() => {
        flushing = null;
      });
    return flushing;
  }

  async function doFlush() {
    while (pending.size > 0 && !closing) {
      const paths = [...pending];
      pending.clear();

      const affected = new Set();

      for (const path of paths) {
        if (entrySet.has(path)) affected.add(path);
        // Importers rebuild on any event; after a deletion that surfaces the
        // now-broken @import.
        for (const [entry, { dependencies }] of state) {
          if (dependencies.has(path)) affected.add(entry);
        }
      }

      // Deleted entries are removed after every build finishes (see
      // removeEmptyParents).
      for (const gone of await Promise.all([...affected].map(rebuild))) {
        if (gone) await removeEntry(gone);
      }
    }
  }

  // Drops a deleted entry from the watch state and removes its output.
  async function removeEntry(entry) {
    state.delete(entry);
    // The output path is derived, not taken from a successful build: an entry
    // that never built this session (it failed, or was deleted before the
    // initial build) may still have an output from an earlier run.
    const outputPath = outputPathFor(entry, inputDir, outputDir);
    try {
      await rm(outputPath);
      await removeEmptyParents(outputPath);
      log.removed(outputPath);
    } catch (e) {
      // ENOENT: there was no output (or it's already removed). Anything else
      // (EACCES/EPERM/EBUSY — common on Windows when something else holds
      // the file) mustn't take down the watcher either.
      if (e?.code !== "ENOENT") log.warn(`could not remove ${outputPath}: ${e?.message ?? e}`);
    }
  }

  // Removes the folders a deleted output leaves empty, up to but not including
  // outputDir. Stops at the first folder that still holds something (or that
  // can't be removed, e.g. one held open on Windows): it's cosmetic, so no
  // error is worth reporting. Safe against concurrent writes: deleted entries
  // are removed only after every rebuild in their batch has finished, and
  // batches never overlap.
  async function removeEmptyParents(file) {
    for (let dir = dirname(file); dir !== outputDir; dir = dirname(dir)) {
      try {
        await rmdir(dir);
      } catch {
        return;
      }
    }
  }

  watcher.on("add", schedule);
  watcher.on("change", schedule);
  watcher.on("unlink", schedule);
  // Without an "error" listener, chokidar inherits EventEmitter's default of
  // crashing the process — EMFILE on Linux/macOS is the realistic trigger.
  watcher.on("error", (e) => log.warn(`watcher error: ${e?.message ?? e}`));

  // Shutdown can start at any point from here on — while the watcher scans,
  // during the initial build, or later — so the abort listener goes on now.
  const stopped = new Promise((resolveExit) => {
    const shutdown = async () => {
      // Order matters: stop accepting new events, drain the in-flight flush
      // (so we don't tear the watcher down mid-write), then close chokidar.
      closing = true;
      if (timer) clearTimeout(timer);
      // Nothing here may reject: an unsettled promise leaves watch() hanging and
      // the rejection would kill the process with code 1, breaking the
      // documented "SIGINT exits 0" contract.
      try {
        await flushing;
        await watcher.close();
      } catch (e) {
        log.warn(`shutdown error: ${e?.message ?? e}`);
      }
      resolveExit(0);
    };
    const onAbort = () => void shutdown();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });

  // The initial build runs only once the watcher is ready: a write before
  // `ready` is read by the build, a write after it arrives as an event. The
  // other order loses writes that land between a file's read and its watch
  // starting (`ignoreInitial` takes that newer content as the baseline).
  // It goes through flush() like any rebuild, so the single-flight lock keeps
  // later events from running alongside it and drains them after it.
  // An abort before `ready` skips the build; one during it lets the builds
  // already started finish, starts no more, and skips "ready".
  await Promise.race([new Promise((ready) => watcher.once("ready", ready)), stopped]);
  if (!closing) {
    for (const entry of entries) pending.add(entry);
    const start = performance.now();
    await flush();
    if (!closing) {
      // Counted from state, not from build results: a startup event can
      // rebuild an entry twice, and its latest outcome is what counts.
      const records = [...state.values()];
      log.summary(records.filter((r) => r.ok).length, records.length, performance.now() - start);
      log.ready();
    }
  }

  // The CLI — not this function — turns the returned code into the process
  // exit code.
  return await stopped;
}
