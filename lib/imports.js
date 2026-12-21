import { basename, dirname, join, resolve } from "node:path";

import { statOrNull } from "./resolve.js";

const NPM_PREFIX = "npm:";

/**
 * lightningcss `resolver.resolve` hook: an import specifier to a file path.
 * Specifiers resolve as in CSS, relative to the importing file, so a bare
 * `@import "pkg/x.css"` never changes meaning when a package of that name
 * gets installed. The `npm:` prefix opts into a package lookup instead.
 */
export async function resolveImport(specifier, originatingFile) {
  if (!specifier.startsWith(NPM_PREFIX)) return resolve(dirname(originatingFile), specifier);

  const { name, subpath } = parseNpmSpecifier(specifier);

  // Node's lookup: the nearest `node_modules/<name>` from the importing file
  // up. Paths stay as written, like every other path check here, so a
  // symlinked package (npm link, pnpm) is entered under its link path.
  for (let dir = dirname(originatingFile); ; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      const packageDir = join(dir, "node_modules", name);
      const info = await statOrNull(packageDir);
      if (info?.isDirectory()) return join(packageDir, subpath);
    }
    if (dirname(dir) === dir) break;
  }
  throw new Error(`cannot find package '${name}' for '${specifier}'`);
}

// `npm:<name>/<file>` or `npm:@scope/<name>/<file>`. The file is required: a
// bare `npm:pkg` is rejected rather than guessing an entry (`style` field,
// `exports` conditions), so it can be given a meaning later without a break.
function parseNpmSpecifier(specifier) {
  const segments = specifier.slice(NPM_PREFIX.length).split("/");
  const nameLength = segments[0].startsWith("@") ? 2 : 1;
  const nameSegments = segments.slice(0, nameLength);
  const subpath = segments.slice(nameLength).join("/");

  if (nameSegments.length < nameLength || nameSegments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`invalid package name in '${specifier}'`);
  }
  const name = nameSegments.join("/");
  if (subpath === "") {
    throw new Error(
      `'${specifier}' must name a file in the package, e.g. '${NPM_PREFIX}${name}/dist/${nameSegments.at(-1)}.css'`,
    );
  }
  return { name, subpath };
}
