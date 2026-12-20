import { existsSync } from "node:fs";
import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import { createTmp, readText, sleep, startWatcher, writeFiles } from "./helpers.js";

const INITIAL_TIMEOUT = 5_000;
const REBUILD_TIMEOUT = 5_000;

async function waitBuilt(watcher, src, dst, { since = 0, ...opts } = {}) {
  return watcher.waitFor((out) => out.slice(since).includes(`${src} → ${dst}`), opts);
}

describe("watch", () => {
  test("the initial build ends with a summary before 'ready'", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `@import "./missing.css";\n`,
    });

    const watcher = startWatcher(["src/*.css"], { cwd: dir });
    const { stdout } = await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    expect(stdout).toMatch(/\nbuilt 1 of 2 files in \d+ms\nready\n$/);

    await watcher.shutdown();
  });

  test("modifying an entry rebuilds only that entry", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `.b { color: blue; }\n`,
    });

    const watcher = startWatcher(["src/*.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const before = watcher.stdout.length;
    await writeFile(join(dir, "src/a.css"), `.a { color: green; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: before,
      timeout: REBUILD_TIMEOUT,
    });
    await sleep(100);

    const since = watcher.stdout.slice(before);
    expect(since).toContain(`${join("src", "a.css")} → ${join("dist", "a.css")}`);
    expect(since).not.toContain(`${join("src", "b.css")} → ${join("dist", "b.css")}`);
    expect(await readText(dir, "dist/a.css")).toContain("green");

    await watcher.shutdown();
  });

  test("modifying a shared partial rebuilds all importers, not siblings", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/one.css": `@import "./vars.css";\n.one { color: var(--fg); }\n`,
      "src/two.css": `@import "./vars.css";\n.two { color: var(--fg); }\n`,
      "src/three.css": `.three { color: red; }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const watcher = startWatcher(["src/one.css", "src/two.css", "src/three.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const before = watcher.stdout.length;
    await writeFile(join(dir, "src/vars.css"), `:root { --fg: #222; }\n`);
    await waitBuilt(watcher, join("src", "one.css"), join("dist", "one.css"), {
      since: before,
      timeout: REBUILD_TIMEOUT,
    });
    await waitBuilt(watcher, join("src", "two.css"), join("dist", "two.css"), {
      since: before,
      timeout: REBUILD_TIMEOUT,
    });
    await sleep(100);

    const since = watcher.stdout.slice(before);
    expect(since).toContain(`${join("src", "one.css")} → ${join("dist", "one.css")}`);
    expect(since).toContain(`${join("src", "two.css")} → ${join("dist", "two.css")}`);
    expect(since).not.toContain(`${join("src", "three.css")} → ${join("dist", "three.css")}`);
    expect(await readText(dir, "dist/one.css")).toContain("#222");

    await watcher.shutdown();
  });

  test("modifying a file not in any dep graph rebuilds nothing", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/unrelated.txt": `hello\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const before = watcher.stdout.length;
    await writeFile(join(dir, "src/unrelated.txt"), `world\n`);
    await sleep(200);
    expect(watcher.stdout.slice(before)).toBe("");

    await watcher.shutdown();
  });

  test("parse error preserves prior output and keeps watcher running", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });
    const good = await readText(dir, "dist/a.css");

    const beforeErr = watcher.stderr.length;
    await writeFile(join(dir, "src/a.css"), `@@@ not css {\n`);
    await watcher.waitFor((_, err) => err.slice(beforeErr).includes("✗"), {
      timeout: REBUILD_TIMEOUT,
    });
    expect(await readText(dir, "dist/a.css")).toBe(good);

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/a.css"), `.a { color: #00f; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(watcher.stdout.slice(beforeFix)).toContain(`${join("src", "a.css")} → ${join("dist", "a.css")}`);
    expect(await readText(dir, "dist/a.css")).toContain("#00f");

    await watcher.shutdown();
  });

  test("a rebuild reports lightningcss warnings", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });
    expect(watcher.stderr).toBe("");

    const before = watcher.stderr.length;
    await writeFile(join(dir, "src/a.css"), `.a:hover-foo { color: red; }\n`);
    await watcher.waitFor((_, err) => err.slice(before).includes("⚠"), { timeout: REBUILD_TIMEOUT });
    expect(watcher.stderr.slice(before)).toMatch(/⚠ src[\\/]a\.css: .*hover-foo.* at src[\\/]a\.css:1:\d+/);

    await watcher.shutdown();
  });

  test("deleting an imported partial surfaces an error", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@import "./vars.css";\n.a { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const beforeErr = watcher.stderr.length;
    await rm(join(dir, "src/vars.css"));
    await watcher.waitFor((_, err) => err.slice(beforeErr).includes("✗"), {
      timeout: REBUILD_TIMEOUT,
    });

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/vars.css"), `:root { --fg: #333; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(watcher.stdout.slice(beforeFix)).toContain(`${join("src", "a.css")} → ${join("dist", "a.css")}`);

    await watcher.shutdown();
  });

  test("entry with failed initial build recovers when missing import is created", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@import "./missing.css";\n.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitFor((_, err) => err.includes("✗"), { timeout: INITIAL_TIMEOUT });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/missing.css"), `:root { --fg: #111; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);

    await watcher.shutdown();
  });

  test("previously-built entry recovers when a newly-added missing import is created", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const beforeErr = watcher.stderr.length;
    await writeFile(join(dir, "src/a.css"), `@import "./missing.css";\n.a { color: #00f; }\n`);
    await watcher.waitFor((_, err) => err.slice(beforeErr).includes("✗"), {
      timeout: REBUILD_TIMEOUT,
    });

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/missing.css"), `:root { --fg: #111; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(await readText(dir, "dist/a.css")).toContain("#00f");

    await watcher.shutdown();
  });

  test("entry whose output could not be written recovers when a partial is edited", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@import "./vars.css";\n.a { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
      // A directory sits at the output path, so the bundle succeeds but the
      // write fails — the entry's dep graph must survive that.
      "dist/a.css/keep": "",
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitFor((_, err) => err.includes("✗"), { timeout: INITIAL_TIMEOUT });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    await rm(join(dir, "dist", "a.css"), { recursive: true });

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/vars.css"), `:root { --fg: #333; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(await readText(dir, "dist/a.css")).toContain("#333");

    await watcher.shutdown();
  });

  test("deleting a file that is both an entry and a dependency rebuilds its importers", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@import "./vars.css";\n.app { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const watcher = startWatcher(["src/styles.css", "src/vars.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const beforeErr = watcher.stderr.length;
    await rm(join(dir, "src/vars.css"));
    await watcher.waitFor((out) => out.includes(`removed ${join("dist", "vars.css")}`), {
      timeout: REBUILD_TIMEOUT,
    });
    // The importer rebuilds and surfaces the now-broken @import.
    await watcher.waitFor((_, err) => err.slice(beforeErr).includes("✗"), {
      timeout: REBUILD_TIMEOUT,
    });
    expect(watcher.stderr.slice(beforeErr)).toContain(join("src", "styles.css"));

    await watcher.shutdown();
  });

  test("deleting a known entry removes its output", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `.b { color: blue; }\n`,
    });

    const watcher = startWatcher(["src/*.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });
    expect(existsSync(join(dir, "dist/b.css"))).toBe(true);

    await rm(join(dir, "src/b.css"));
    await watcher.waitFor((out) => out.includes(`removed ${join("dist", "b.css")}`), {
      timeout: REBUILD_TIMEOUT,
    });
    expect(existsSync(join(dir, "dist/b.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);

    await watcher.shutdown();
  });

  test("deleting an entry whose build failed removes its output from an earlier run", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `@import "./missing.css";\n`,
      "dist/b.css": `.b{color:#00f}`,
    });

    const watcher = startWatcher(["src/*.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    await rm(join(dir, "src/b.css"));
    await watcher.waitForLine(`removed ${join("dist", "b.css")}`, { timeout: REBUILD_TIMEOUT });
    expect(existsSync(join(dir, "dist/b.css"))).toBe(false);

    await watcher.shutdown();
  });

  test("deleting an entry removes the output folders it leaves empty, never the output dir", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/sub/c.css": `.c { color: red; }\n`,
      "src/sub/deep/b.css": `.b { color: red; }\n`,
    });

    const watcher = startWatcher(["src/**/*.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const removed = async (file) => {
      await rm(join(dir, "src", file));
      await watcher.waitForLine(`removed ${join("dist", file)}`, { timeout: REBUILD_TIMEOUT });
    };

    await removed(join("sub", "deep", "b.css"));
    expect(existsSync(join(dir, "dist/sub/deep"))).toBe(false);
    expect(existsSync(join(dir, "dist/sub/c.css"))).toBe(true);

    await removed(join("sub", "c.css"));
    expect(existsSync(join(dir, "dist/sub"))).toBe(false);

    await removed("a.css");
    expect(existsSync(join(dir, "dist"))).toBe(true);

    await watcher.shutdown();
  });

  test("deleted entry re-enters the watch set when recreated", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    await rm(join(dir, "src/a.css"));
    await watcher.waitFor((out) => out.includes(`removed ${join("dist", "a.css")}`), {
      timeout: REBUILD_TIMEOUT,
    });

    const beforeFix = watcher.stdout.length;
    await writeFile(join(dir, "src/a.css"), `.a { color: #00f; }\n`);
    await waitBuilt(watcher, join("src", "a.css"), join("dist", "a.css"), {
      since: beforeFix,
      timeout: REBUILD_TIMEOUT,
    });
    expect(await readText(dir, "dist/a.css")).toContain("#00f");

    await watcher.shutdown();
  });

  test("symlinked output dir inside inputDir is not watched", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      // An @import from the output dir makes a watched change there observable.
      "proj/src/a.css": `@import "../dist/tokens.css";\n.a { color: var(--fg); }\n`,
      "shared/dist/tokens.css": `:root { --fg: red; }\n`,
    });
    const proj = join(dir, "proj");
    // "junction" lets Windows create it without admin rights; ignored elsewhere.
    await symlink(join(dir, "shared", "dist"), join(proj, "dist"), "junction");

    const watcher = startWatcher(["-i", ".", "src/a.css"], { cwd: proj });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const before = watcher.stdout.length;
    await writeFile(join(dir, "shared/dist/tokens.css"), `:root { --fg: blue; }\n`);
    await sleep(300);
    expect(watcher.stdout.slice(before)).toBe("");

    await watcher.shutdown();
  });

  test("new file under inputDir is ignored (entries are fixed at startup)", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/*.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const before = watcher.stdout.length;
    await writeFile(join(dir, "src/b.css"), `.b { color: #00f; }\n`);
    await sleep(200);
    expect(watcher.stdout.slice(before)).toBe("");
    expect(existsSync(join(dir, "dist/b.css"))).toBe(false);

    await watcher.shutdown();
  });

  // Skipped on Windows: child.kill("SIGINT") from Node doesn't deliver SIGINT
  // (Windows has no real signals; the process is killed forcefully and exitCode
  // comes back null). Real Ctrl+C in a console works because Windows generates
  // CTRL_C_EVENT, but that path isn't reachable from a spawned child.
  test.skipIf(process.platform === "win32")("SIGINT exits cleanly with code 0", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const watcher = startWatcher(["src/a.css"], { cwd: dir });
    await watcher.waitForLine("ready", { timeout: INITIAL_TIMEOUT });

    const exitCode = await watcher.shutdown();
    expect(exitCode).toBe(0);
  });

  test("silent mode suppresses stdout but not stderr errors", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@@@ not css {\n`,
    });

    const watcher = startWatcher(["--silent", "src/a.css"], { cwd: dir });
    await watcher.waitFor((_, err) => err.includes("✗"), { timeout: INITIAL_TIMEOUT });
    await sleep(200);
    expect(watcher.stdout).toBe("");

    await watcher.shutdown();
  });
});
