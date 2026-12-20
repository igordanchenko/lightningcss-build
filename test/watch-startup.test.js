import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import { createTmp, readText, writeFiles } from "./helpers.js";

// The startup race can't be hit reliably from a spawned CLI, so this suite
// drives watch() in-process: chokidar is a fake the test controls, and
// buildEntry wraps the real one so the test decides when a build finishes.
// No step depends on timing, only on the order the test sets.
const fake = vi.hoisted(() => ({
  log: [],
  watcher: null,
  onWatch: null,
  gate: null,
  onBuild: null,
}));

vi.mock("chokidar", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: {
      watch() {
        fake.log.push("watch");
        const watcher = new EventEmitter();
        watcher.close = async () => {
          fake.log.push("close");
        };
        fake.watcher = watcher;
        // watch() attaches its listeners synchronously after this call returns.
        queueMicrotask(() => fake.onWatch?.(watcher));
        return watcher;
      },
    },
  };
});

vi.mock("../lib/build.js", async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    async buildEntry(args) {
      fake.log.push("build:start");
      fake.onBuild?.();
      const record = await original.buildEntry(args);
      if (fake.gate) await fake.gate;
      fake.log.push("build:end");
      return record;
    },
  };
});

const { watch } = await import("../lib/watch.js");

afterEach(() => {
  fake.log = [];
  fake.watcher = null;
  fake.onWatch = null;
  fake.gate = null;
  fake.onBuild = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup({
  silent = true,
  files = { "src/a.css": `.a { color: red; }\n` },
  patterns = ["src/a.css"],
} = {}) {
  const dir = await createTmp();
  await writeFiles(dir, files);
  const controller = new AbortController();
  const run = () =>
    watch({
      patterns,
      inputDir: join(dir, "src"),
      outputDir: join(dir, "dist"),
      cwd: dir,
      silent,
      version: "0.0.0-test",
      signal: controller.signal,
    });
  return { dir, controller, run };
}

/** Swallows writes to `stream` and collects them; afterEach restores it. */
function capture(stream, onChunk = () => {}) {
  let text = "";
  vi.spyOn(stream, "write").mockImplementation((chunk) => {
    text += String(chunk);
    onChunk(text);
    return true;
  });
  return { text: () => text };
}

describe("watch startup", () => {
  test("the initial build starts only after the watcher is ready", async () => {
    const { controller, run } = await setup();
    const built = Promise.withResolvers();
    fake.onWatch = (watcher) => {
      fake.log.push("ready");
      watcher.emit("ready");
    };
    fake.onBuild = built.resolve;

    const exitCode = run();
    await built.promise;
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(fake.log.slice(0, 3)).toEqual(["watch", "ready", "build:start"]);
  });

  test("a change during the initial build is rebuilt after it, not alongside it", async () => {
    // Only the debounce timer is faked: the test fires it by hand while the
    // initial build is held, the moment a premature flush would start a rebuild.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const { dir, controller, run } = await setup();
    const entry = join(dir, "src", "a.css");
    const release = Promise.withResolvers();
    const firstBuild = Promise.withResolvers();
    const rebuilt = Promise.withResolvers();
    let builds = 0;

    fake.onWatch = (watcher) => watcher.emit("ready");
    fake.gate = release.promise;
    fake.onBuild = () => {
      builds += 1;
      if (builds === 1) firstBuild.resolve();
      if (builds === 2) {
        fake.gate = null;
        rebuilt.resolve();
      }
    };

    const exitCode = run();
    await firstBuild.promise;

    // The initial build has started; the file changes under it.
    await writeFiles(dir, { "src/a.css": `.a { color: blue; }\n` });
    fake.watcher.emit("change", entry);
    vi.runAllTimers();
    expect(builds).toBe(1);

    release.resolve();
    await rebuilt.promise;
    // watch() drains startup events before it handles the abort, so the
    // rebuild finishes writing before exitCode resolves.
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(fake.log).toEqual(["watch", "build:start", "build:end", "build:start", "build:end", "close"]);
    expect(await readText(dir, "dist/a.css")).toBe(".a{color:#00f}");
  });

  test("an entry deleted before the initial build loses its output and drops out of the summary", async () => {
    const { dir, controller, run } = await setup({
      silent: false,
      files: {
        "src/a.css": `.a { color: red; }\n`,
        "src/b.css": `.b { color: blue; }\n`,
        "dist/b.css": `.b{color:#00f}`,
      },
      patterns: ["src/*.css"],
    });
    const ready = Promise.withResolvers();
    const stdout = capture(process.stdout, (text) => {
      if (text.includes("ready")) ready.resolve();
    });

    fake.onWatch = async (watcher) => {
      await rm(join(dir, "src", "b.css"));
      watcher.emit("unlink", join(dir, "src", "b.css"));
      watcher.emit("ready");
    };

    const exitCode = run();
    await ready.promise;
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(stdout.text()).toContain(`removed ${join("dist", "b.css")}`);
    expect(stdout.text()).toMatch(/built 1 file in/);
    expect(existsSync(join(dir, "dist/b.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
  });

  test("an entry deleted before the watcher is ready, with no unlink event, is removed without an error", async () => {
    const { dir, controller, run } = await setup({
      silent: false,
      files: {
        "src/a.css": `.a { color: red; }\n`,
        "src/b.css": `.b { color: blue; }\n`,
        "dist/b.css": `.b{color:#00f}`,
      },
      patterns: ["src/*.css"],
    });
    const ready = Promise.withResolvers();
    const stdout = capture(process.stdout, (text) => {
      if (text.includes("ready")) ready.resolve();
    });
    const stderr = capture(process.stderr);

    // Deleted after prepare() expanded the entries, before the watcher
    // started tracking it, so chokidar never reports the unlink.
    fake.onWatch = async (watcher) => {
      await rm(join(dir, "src", "b.css"));
      watcher.emit("ready");
    };

    const exitCode = run();
    await ready.promise;
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(stderr.text()).not.toContain("✗");
    expect(stdout.text()).toContain(`removed ${join("dist", "b.css")}`);
    expect(stdout.text()).toMatch(/built 1 file in/);
    expect(existsSync(join(dir, "dist/b.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
  });

  test("an entry deleted right after its partial changed is removed once, without an error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const { dir, controller, run } = await setup({
      silent: false,
      files: {
        "src/a.css": `@import "./_p.css";\n`,
        "src/_p.css": `.p { color: red; }\n`,
      },
    });
    const ready = Promise.withResolvers();
    const removed = Promise.withResolvers();
    const stdout = capture(process.stdout, (text) => {
      if (text.includes("ready")) ready.resolve();
      if (text.includes("removed")) removed.resolve();
    });
    const stderr = capture(process.stderr);

    fake.onWatch = (watcher) => watcher.emit("ready");

    const exitCode = run();
    await ready.promise;
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);

    // The partial changes and the entry is deleted, but chokidar reports only
    // the change before the batch flushes; the unlink comes in a later batch.
    await writeFiles(dir, { "src/_p.css": `.p { color: blue; }\n` });
    await rm(join(dir, "src", "a.css"));
    fake.watcher.emit("change", join(dir, "src", "_p.css"));
    vi.runAllTimers();
    await removed.promise;

    // The late unlink's batch starts before the abort, and shutdown waits
    // for it, so its (silent) handling is part of what the output shows.
    fake.watcher.emit("unlink", join(dir, "src", "a.css"));
    vi.runAllTimers();
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(stderr.text()).not.toContain("✗");
    expect(stdout.text().split(`removed ${join("dist", "a.css")}`)).toHaveLength(2);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(false);
  });

  test("an abort while entries resolve exits without watching or building", async () => {
    const { controller, run } = await setup();
    controller.abort();

    await expect(run()).resolves.toBe(0);
    expect(fake.log).toEqual([]);
  });

  test("an abort before the watcher is ready skips the initial build", async () => {
    const { controller, run } = await setup();
    const watching = Promise.withResolvers();
    // The watcher never becomes ready on its own.
    fake.onWatch = watching.resolve;

    const exitCode = run();
    await watching.promise;
    controller.abort();
    await expect(exitCode).resolves.toBe(0);

    expect(fake.log).toEqual(["watch", "close"]);
  });

  test("an abort during the initial build finishes it, then stops without rebuilding or 'ready'", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const { dir, controller, run } = await setup({ silent: false });
    const stdout = capture(process.stdout);
    const release = Promise.withResolvers();
    const firstBuild = Promise.withResolvers();

    fake.onWatch = (watcher) => watcher.emit("ready");
    fake.gate = release.promise;
    fake.onBuild = firstBuild.resolve;

    const exitCode = run();
    await firstBuild.promise;

    // A change queued behind the initial build, then Ctrl+C while it runs.
    fake.watcher.emit("change", join(dir, "src", "a.css"));
    vi.runAllTimers();
    controller.abort();
    release.resolve();
    await expect(exitCode).resolves.toBe(0);

    expect(fake.log).toEqual(["watch", "build:start", "build:end", "close"]);
    expect(await readText(dir, "dist/a.css")).toBe(".a{color:red}");
    expect(stdout.text()).not.toContain("ready");
  });
});
