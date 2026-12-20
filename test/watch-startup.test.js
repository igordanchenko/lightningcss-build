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
        watcher.close = async () => {};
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
});

async function setup() {
  const dir = await createTmp();
  await writeFiles(dir, { "src/a.css": `.a { color: red; }\n` });
  const controller = new AbortController();
  const run = () =>
    watch({
      patterns: ["src/a.css"],
      inputDir: join(dir, "src"),
      outputDir: join(dir, "dist"),
      cwd: dir,
      silent: true,
      version: "0.0.0-test",
      signal: controller.signal,
    });
  return { dir, controller, run };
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

    expect(fake.log).toEqual(["watch", "build:start", "build:end", "build:start", "build:end"]);
    expect(await readText(dir, "dist/a.css")).toBe(".a{color:#00f}");
  });
});
