import { existsSync } from "node:fs";
import { chmod, mkdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "vitest";

import pkg from "../package.json" with { type: "json" };
import { createTmp, readText, runCli, writeFiles } from "./helpers.js";

describe("build", () => {
  test("single entry: inlines @imports and minifies", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@import "./vars.css";\n.app { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);

    const out = await readText(dir, "dist/styles.css");
    expect(out).toContain(":root{--fg:#111}");
    expect(out).toContain(".app{color:var(--fg)}");
    expect(out).not.toMatch(/\n/);
  });

  test("nested entry preserves directory structure", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/themes/dark.css": `.dark { color: red; }\n`,
    });

    const { code } = await runCli(["src/themes/dark.css"], { cwd: dir });
    expect(code).toBe(0);

    expect(existsSync(join(dir, "dist/themes/dark.css"))).toBe(true);
    const out = await readText(dir, "dist/themes/dark.css");
    expect(out).toBe(".dark{color:red}");
  });

  test("glob entry produces one output per matched file, structure preserved", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/themes/dark.css": `.dark { color: blue; }\n`,
      "src/themes/light.css": `.light { color: green; }\n`,
    });

    const { code } = await runCli(["src/**/*.css"], { cwd: dir });
    expect(code).toBe(0);

    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/themes/dark.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/themes/light.css"))).toBe(true);
  });

  test("mixed literal + glob entries dedupe correctly", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `.b { color: blue; }\n`,
    });

    const { code } = await runCli(["src/a.css", "src/*.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/b.css"))).toBe(true);
  });

  test("glob pattern written with native path separators matches", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/themes/dark.css": `.dark { color: red; }\n`,
      "src/themes/light.css": `.light { color: green; }\n`,
    });

    // join() produces backslash separators on Windows — tinyglobby would treat
    // them as escape characters without normalization.
    const { code } = await runCli([join("src", "themes", "*.css")], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/themes/dark.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/themes/light.css"))).toBe(true);
  });

  test("default pattern works with a nested -i written with native separators", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "lib/css/a.css": `.a { color: red; }\n`,
    });

    const { code } = await runCli(["-i", join("lib", "css")], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
  });

  test("entry outside inputDir exits 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "other/x.css": `.x { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["other/x.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toBe(`error: entry 'other/x.css' is not under input dir 'src'\n`);
  });

  test("glob match outside inputDir exits 2, named relative to cwd", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "other/x.css": `.x { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["*/*.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toBe(`error: entry '${join("other", "x.css")}' is not under input dir 'src'\n`);
  });

  test("output dir equal to input dir exits 2 without overwriting sources", async () => {
    const dir = await createTmp();
    const source = `.a { color: red; }\n`;
    await writeFiles(dir, {
      "src/a.css": source,
    });

    const { code, stderr } = await runCli(["-i", "src", "-o", "src", "src/a.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("input dir and output dir must differ");
    expect(await readText(dir, "src/a.css")).toBe(source);
  });

  test("symlinked output dir: globs don't re-ingest it, logs keep the given spelling", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "proj/src/a.css": `.a { color: red; }\n`,
      "shared/dist/.keep": "",
    });
    const proj = join(dir, "proj");
    await symlink(join(dir, "shared", "dist"), join(proj, "dist"), "junction");

    for (let run = 0; run < 2; run += 1) {
      const { code, stdout } = await runCli(["-i", ".", "**/*.css"], { cwd: proj });
      expect(code).toBe(0);
      expect(stdout).toContain(`✓ ${join("dist", "src", "a.css")}  `);
    }
    expect(existsSync(join(dir, "shared/dist/src/a.css"))).toBe(true);
    expect(existsSync(join(dir, "shared/dist/dist"))).toBe(false);
  });

  test("symlinked entry builds under its own path, even when its target is outside inputDir", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "other/x.css": `.x { color: red; }\n`,
    });
    await mkdir(join(dir, "src"));
    await symlink(join(dir, "other", "x.css"), join(dir, "src", "x.css"));

    for (const args of [["src/x.css"], ["src/*.css"]]) {
      const { code } = await runCli(args, { cwd: dir });
      expect(code).toBe(0);
      expect(await readText(dir, "dist/x.css")).toContain(".x{color:red}");
    }
  });

  test("input dir inside output dir exits 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["-i", "src", "-o", "."], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("must not be inside output dir");
    expect(existsSync(join(dir, "a.css"))).toBe(false);
  });

  test.each(["out", "out/css"])("output dir blocked by a file exits 2 (-o %s)", async (outputDir) => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      out: "not a directory\n",
    });

    const { code, stderr, stdout } = await runCli(["-o", outputDir], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toBe(`error: output dir '${join(...outputDir.split("/"))}' is not a directory\n`);
    expect(stdout).toBe("");
  });

  test("literal entry inside output dir exits 2 without overwriting sources", async () => {
    const dir = await createTmp();
    const source = `.evil { color: green; }\n`;
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/out/a.css": source,
    });

    const { code, stderr } = await runCli(["-i", "src", "-o", "src/out", "src/out/a.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("is inside output dir");
    expect(await readText(dir, "src/out/a.css")).toBe(source);
  });

  test("globs skip the output dir and node_modules, so rebuilds don't nest outputs", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "a.css": `.a { color: red; }\n`,
      "src1/b.css": `.b { color: blue; }\n`,
      "node_modules/pkg/x.css": `.x { color: red; }\n`,
    });

    for (let run = 0; run < 2; run += 1) {
      const { code } = await runCli(["-i", ".", "**/*.css"], { cwd: dir });
      expect(code).toBe(0);
    }
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/src1/b.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/dist"))).toBe(false);
    expect(existsSync(join(dir, "dist/node_modules"))).toBe(false);
  });

  test("a glob into a dot-folder of the output dir matches nothing there", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "dist/.vite/v.css": `.v { color: red; }\n`,
      "src/s.css": `.s { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["-i", ".", "-o", "dist", "dist/.vite/*.css", "src/*.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("no files matched 'dist/.vite/*.css'");
    expect(existsSync(join(dir, "dist/dist"))).toBe(false);
  });

  test("@import-only partials are not emitted as standalone outputs", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@import "./vars.css";\n.app { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/styles.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/vars.css"))).toBe(false);
  });

  test("partial that is also an entry is both inlined and emitted", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@import "./vars.css";\n.app { color: var(--fg); }\n`,
      "src/vars.css": `:root { --fg: #111; }\n`,
    });

    const { code } = await runCli(["src/styles.css", "src/vars.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(await readText(dir, "dist/vars.css")).toBe(":root{--fg:#111}");
    expect(await readText(dir, "dist/styles.css")).toContain(":root{--fg:#111}");
  });

  test("byte order marks are stripped from the entry and its partials", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `\uFEFF@import "./a.css";\n@import "./b.css";\n.app { color: red; }\n`,
      "src/a.css": `.a { color: blue; }\n`,
      "src/b.css": `\uFEFF.b { color: green; }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(await readText(dir, "dist/styles.css")).toBe(".a{color:#00f}.b{color:green}.app{color:red}");
  });

  test("browserslist in package.json affects output", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "package.json": JSON.stringify({ name: "t", browserslist: ["chrome 100"] }),
      "src/styles.css": `.app { color: red; & .child { color: blue; } }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);
    const out = await readText(dir, "dist/styles.css");
    expect(out).not.toContain("&");
    expect(out).toContain(".app .child");
  });

  test(".browserslistrc is respected", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      ".browserslistrc": `chrome 100\n`,
      "src/styles.css": `.app { color: red; & .child { color: blue; } }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);
    const out = await readText(dir, "dist/styles.css");
    expect(out).not.toContain("&");
    expect(out).toContain(".app .child");
  });

  test("no browserslist config: defaults apply, build succeeds", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `.app { color: red; }\n`,
    });

    const { code } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/styles.css"))).toBe(true);
  });

  test("invalid browserslist query exits 2 without building", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "package.json": JSON.stringify({ name: "t", browserslist: ["not-a-real-query 123"] }),
      "src/styles.css": `.app { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toMatch(/^error: Unknown browser query `not-a-real-query 123`/);
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  test("conflicting browserslist configs exit 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "package.json": JSON.stringify({ name: "t", browserslist: ["defaults"] }),
      ".browserslistrc": "defaults\n",
      "src/styles.css": `.app { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toMatch(/^error: .*browserslist/i);
  });

  test("missing @import target: exit 1 with file info", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@import "./does-not-exist.css";\n.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toContain(`open '${join("src", "does-not-exist.css")}' at ${join("src", "styles.css")}:1:1`);
    expect(stderr).not.toContain(dir);
  });

  test("parse error: exit 1 with file:line:col", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/styles.css": `@@@ not css {\n`,
    });

    const { code, stderr } = await runCli(["src/styles.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toMatch(/styles\.css.*:\d+:\d+/);
  });

  test("parse error in an imported partial points at the partial", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/q.css": `@import "./p.css";\n.q { color: red; }\n`,
      "src/p.css": `.p { color: red; }\n@@@ not css {\n`,
    });

    const { code, stderr } = await runCli(["src/q.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toMatch(/src[\\/]q\.css: .* at src[\\/]p\.css:2:\d+/);
  });

  test("missing @import in a nested partial points at the importing partial", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/d.css": `@import "./c.css";\n`,
      "src/c.css": `@import "./nope.css";\n`,
    });

    const { code, stderr } = await runCli(["src/d.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toMatch(/src[\\/]d\.css: .* at src[\\/]c\.css:1:1/);
  });

  test("lightningcss warnings go to stderr, even with --silent, without failing the build", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/q.css": `@import "./p.css";\n.q { color: red; }\n`,
      "src/p.css": `.p { color: red; }\n.d:hover-foo { color: red; }\n`,
    });

    const { code, stdout, stderr } = await runCli(["-s", "src/q.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/⚠ src[\\/]q\.css: .*hover-foo.* at src[\\/]p\.css:2:\d+/);
    expect(await readText(dir, "dist/q.css")).toContain(".q{color:red}");
  });

  test("npm: imports resolve from the nearest node_modules up from the importing file", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/deep/a.css": `@import "npm:pkg/dist/x.css";\n@import "npm:@scope/ui/b.css";\n`,
      "node_modules/pkg/dist/x.css": `.x { color: red; }\n`,
      "node_modules/@scope/ui/b.css": `.b { color: red; }\n`,
      // Shadowed by src/node_modules/near, which is nearer to the importer.
      "src/c.css": `@import "npm:near/n.css";\n`,
      "node_modules/near/n.css": `.far { color: red; }\n`,
      "src/node_modules/near/n.css": `.near { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/deep/a.css", "src/c.css"], { cwd: dir });
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(await readText(dir, "dist/deep/a.css")).toBe(".x,.b{color:red}");
    expect(await readText(dir, "dist/c.css")).toBe(".near{color:red}");
  });

  test("a bare @import stays relative, even when a package of that name exists", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@import "pkg/x.css";\n`,
      "node_modules/pkg/x.css": `.x { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/a.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toContain(join("src", "pkg", "x.css"));
  });

  test("npm: import errors point at the @import", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/missing.css": `\n@import "npm:nope/x.css";\n`,
      "src/nofile.css": `@import "npm:pkg";\n`,
      "src/badname.css": `@import "npm:@scope";\n`,
      "node_modules/pkg/x.css": `.x { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/*.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stderr).toMatch(
      /src[\\/]missing\.css: cannot find package 'nope' for 'npm:nope\/x\.css' at src[\\/]missing\.css:2:1/,
    );
    expect(stderr).toMatch(
      /src[\\/]nofile\.css: 'npm:pkg' must name a file in the package, e\.g\. 'npm:pkg\/dist\/pkg\.css'/,
    );
    expect(stderr).toMatch(/src[\\/]badname\.css: invalid package name in 'npm:@scope'/);
  });

  test("one unmatched glob among several: exit 2, nothing built", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/a.css", "src/nope/*.css", "src/zip/*.css"], {
      cwd: dir,
    });
    expect(code).toBe(2);
    expect(stderr).toContain(`no files matched 'src/nope/*.css', 'src/zip/*.css'`);
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  test("missing literal entry exits 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/a.css", "src/mian.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain(`entry 'src/mian.css' does not exist`);
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  // chmod can't deny access on Windows, and root bypasses it.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "unreadable input dir reports the real error, not 'does not exist'",
    async () => {
      const dir = await createTmp();
      await writeFiles(dir, {
        "locked/src/a.css": `.a { color: red; }\n`,
      });
      // Restored before the temp dir's cleanup, which couldn't remove it.
      await chmod(join(dir, "locked"), 0o000);
      const { code, stderr } = await runCli(["-i", "locked/src"], { cwd: dir }).finally(() =>
        chmod(join(dir, "locked"), 0o755),
      );
      expect(code).toBe(1);
      expect(stderr).toContain("EACCES");
      expect(stderr).not.toContain("does not exist");
    },
  );

  test("directory as literal entry exits 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/themes/dark.css": `.dark { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/themes"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain(`entry 'src/themes' is not a file`);
  });

  test.each([[["!src/_*.css"]], [["src/**/*.css", "!src/**/_*.css"]]])(
    "exclusion patterns are unsupported and exit 2 (%j)",
    async (args) => {
      const dir = await createTmp();
      await writeFiles(dir, {
        "src/a.css": `.a { color: red; }\n`,
        "src/_vars.css": `:root { --fg: #111; }\n`,
      });

      const { code, stderr } = await runCli(args, { cwd: dir });
      expect(code).toBe(2);
      expect(stderr).toContain("exclusion patterns are not supported");
      expect(existsSync(join(dir, "dist"))).toBe(false);
    },
  );

  test("globs skip _-prefixed partials at any depth, but not _-prefixed folders", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@import "./sub/_vars.css";\n.a { color: var(--fg); }\n`,
      "src/_mixins.css": `.m { color: red; }\n`,
      "src/sub/b.css": `.b { color: red; }\n`,
      "src/sub/_vars.css": `:root { --fg: #111; }\n`,
      "src/_internal/c.css": `.c { color: red; }\n`,
    });

    const { code } = await runCli(["src/**/*.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/sub/b.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/_internal/c.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/_mixins.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/sub/_vars.css"))).toBe(false);
  });

  test("a literal path to a partial builds it", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/_theme.css": `.t { color: red; }\n`,
    });

    const { code } = await runCli(["src/_theme.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/_theme.css"))).toBe(true);
  });

  test("a glob that matches only partials exits 2 with a hint", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/sub/_vars.css": `:root { --fg: #111; }\n`,
    });

    const { code, stderr } = await runCli(["src/a.css", "src/sub/*.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain(`no files matched 'src/sub/*.css' (globs skip _-prefixed partials`);
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  test("a glob that matches nothing at all gets no partials hint", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["src/sub/*.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain(`no files matched 'src/sub/*.css'`);
    expect(stderr).not.toContain("partials");
  });

  test("existing file whose path contains glob syntax is used as-is", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "app/(marketing)/page.css": `.m { color: red; }\n`,
      "app/[slug]/page.css": `.s { color: red; }\n`,
    });

    const { code } = await runCli(["-i", "app", "app/(marketing)/page.css", "app/[slug]/page.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/(marketing)/page.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/[slug]/page.css"))).toBe(true);
  });

  test("!(…) extglob is a positive pattern, not an exclusion", async () => {
    const dir = await createTmp();
    // Read as an exclusion, the argument would leave only the default
    // `./*.css` (a.css) — so the outputs tell the two readings apart.
    await writeFiles(dir, {
      "a.css": `.a { color: red; }\n`,
      "theme.pcss": `.t { color: red; }\n`,
      "print.pcss": `.p { color: red; }\n`,
    });

    const { code } = await runCli(["-i", ".", "!(print).pcss"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/theme.pcss"))).toBe(true);
    expect(existsSync(join(dir, "dist/print.pcss"))).toBe(false);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(false);
  });

  test("a glob that names node_modules still matches nothing inside it", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "node_modules/theme/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["-i", ".", "node_modules/theme/*.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("no files matched 'node_modules/theme/*.css'");
  });

  test("literal entry inside node_modules exits 2", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "node_modules/theme/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["-i", ".", "node_modules/theme/a.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("@import it from an entry instead");
  });

  test("globs skip node_modules below a dot-folder and below an input dir inside node_modules", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      ".storybook/preview.css": `.p { color: red; }\n`,
      ".storybook/node_modules/pkg/x.css": `.x { color: red; }\n`,
      "node_modules/theme/src/s.css": `.s { color: red; }\n`,
      "node_modules/theme/src/node_modules/dep/d.css": `.d { color: red; }\n`,
    });

    expect((await runCli(["-i", ".", ".storybook/**/*.css"], { cwd: dir })).code).toBe(0);
    expect(existsSync(join(dir, "dist/.storybook/preview.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/.storybook/node_modules"))).toBe(false);

    // pnpm-style links in node_modules are skipped by where they sit, whether
    // the target is outside inputDir or elsewhere inside it.
    const store = await createTmp();
    await writeFiles(store, { "pkg/y.css": `.y { color: red; }\n` });
    await writeFiles(dir, { "vendor/pkg/z.css": `.z { color: red; }\n` });
    await symlink(join(store, "pkg"), join(dir, ".storybook", "node_modules", "outside"), "junction");
    await symlink(join(dir, "vendor", "pkg"), join(dir, ".storybook", "node_modules", "inside"), "junction");
    const linked = await runCli(["-i", ".", ".storybook/**/*.css"], { cwd: dir });
    expect(linked.stderr).toBe("");
    expect(linked.code).toBe(0);
    expect(existsSync(join(dir, "dist/vendor"))).toBe(false);

    const inputDir = join("node_modules", "theme", "src");
    expect((await runCli(["-i", inputDir, "-o", "out", "node_modules/theme/src/**/*.css"], { cwd: dir })).code).toBe(0);
    expect(existsSync(join(dir, "out/s.css"))).toBe(true);
    expect(existsSync(join(dir, "out/node_modules"))).toBe(false);
  });

  // Glob syntax in the dir name must match literally; a dir under
  // node_modules must not trip the node_modules skip.
  test.each([["lib"], ["app(v2)/src"], ["node_modules/theme/src"]])(
    "default pattern works with input dir %s",
    async (inputDir) => {
      const dir = await createTmp();
      await writeFiles(dir, {
        [`${inputDir}/a.css`]: `.a { color: red; }\n`,
      });

      const { code } = await runCli(["-i", join(...inputDir.split("/"))], { cwd: dir });
      expect(code).toBe(0);
      expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    },
  );

  test("globs match files only, never the contents of a matching folder", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/vendor.css/inner.css": `.inner { color: blue; }\n`,
      "src/themes/dark.css": `.dark { color: red; }\n`,
    });

    const { code } = await runCli(["src/*.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/vendor.css"))).toBe(false);

    const { code: braceCode, stderr } = await runCli(["src/{themes,nope}"], { cwd: dir });
    expect(braceCode).toBe(2);
    expect(stderr).toContain(`no files matched 'src/{themes,nope}'`);
  });

  test("no entries: defaults to <input-dir>/*.css, minus partials", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/nested/b.css": `.b { color: blue; }\n`,
      "src/vendor.css/inner.css": `.inner { color: blue; }\n`,
      "src/_vars.css": `:root { --fg: #111; }\n`,
    });

    const { code } = await runCli([], { cwd: dir });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "dist/a.css"))).toBe(true);
    expect(existsSync(join(dir, "dist/_vars.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/nested/b.css"))).toBe(false);
    expect(existsSync(join(dir, "dist/vendor.css"))).toBe(false);
  });

  test("no entries and only partials in <input-dir>: exit 2 with a hint", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/_vars.css": `:root { --fg: #111; }\n`,
    });

    const { code, stderr } = await runCli([], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain(`no files matched '${join("src", "*.css")}' (globs skip _-prefixed partials`);
  });

  test("--output-dir writes outputs to a custom directory, structure preserved", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "styles/index.css": `.a { color: red; }\n`,
      "styles/components/button.css": `.btn { color: blue; }\n`,
    });

    const { code } = await runCli(["-i", "styles", "-o", join("build", "css"), "styles/**/*.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(await readText(dir, "build/css/index.css")).toBe(".a{color:red}");
    expect(existsSync(join(dir, "build/css/components/button.css"))).toBe(true);
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  test("unknown option exits 2 with an error message", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stderr } = await runCli(["--no-such-flag", "src/a.css"], { cwd: dir });
    expect(code).toBe(2);
    expect(stderr).toContain("error:");
    expect(existsSync(join(dir, "dist"))).toBe(false);
  });

  test("--version: prints version from package.json", async () => {
    const dir = await createTmp();
    const { code, stdout } = await runCli(["--version"], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(pkg.version);
  });

  test("writes output files with non-empty content", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { padding: 4px; }\n`,
    });

    const { code } = await runCli(["src/a.css"], { cwd: dir });
    expect(code).toBe(0);
    const info = await stat(join(dir, "dist/a.css"));
    expect(info.size).toBeGreaterThan(0);
  });

  test("stdout: header, per-entry line with the size, summary", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stdout } = await runCli(["src/a.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout.split("\n")[0]).toBe(`lightningcss-build v${pkg.version} building src`);
    expect(stdout.split("\n")[1]).toBe(`✓ ${join("dist", "a.css")}  0.01 kB`);
    expect(stdout).toMatch(/built 1 file in (\d+ms|\d+\.\ds)/);
  });

  test("stdout: header names the current directory as '.' with -i .", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "a.css": `.a { color: red; }\n`,
    });

    const { code, stdout } = await runCli(["-i", "."], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout.split("\n")[0]).toBe(`lightningcss-build v${pkg.version} building .`);
  });

  test("stdout: summary pluralizes for multiple entries", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `.b { color: blue; }\n`,
    });

    const { code, stdout } = await runCli(["src/*.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout).toMatch(/built 2 files in (\d+ms|\d+\.\ds)/);
  });

  test("stdout: sizes are aligned", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/long.css": `.a { content: "${"x".repeat(12000)}"; }\n`,
    });

    const { code, stdout } = await runCli([], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout.split("\n").slice(1, 3)).toEqual([
      `✓ ${join("dist", "a.css")}      0.01 kB`,
      `✓ ${join("dist", "long.css")}  12.01 kB`,
    ]);
  });

  test("partial failure: exit 1, summary shows X of N", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
      "src/b.css": `@@@ not css {\n`,
    });

    const { code, stdout, stderr } = await runCli(["src/*.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stdout).toMatch(/built 1 of 2 files in (\d+ms|\d+\.\ds)/);
    expect(stderr).toContain("✗");
  });

  test("silent mode suppresses stdout on success", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `.a { color: red; }\n`,
    });

    const { code, stdout } = await runCli(["--silent", "src/a.css"], { cwd: dir });
    expect(code).toBe(0);
    expect(stdout).toBe("");
  });

  test("silent mode still emits stderr errors on failure", async () => {
    const dir = await createTmp();
    await writeFiles(dir, {
      "src/a.css": `@@@ not css {\n`,
    });

    const { code, stdout, stderr } = await runCli(["-s", "src/a.css"], { cwd: dir });
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("✗");
  });
});
