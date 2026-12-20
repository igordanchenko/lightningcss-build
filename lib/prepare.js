import { resolveEntries, validateDirs } from "./resolve.js";
import { resolveTargets } from "./targets.js";

export async function prepare({ patterns, inputDir, outputDir, cwd = process.cwd() }) {
  await validateDirs(inputDir, outputDir, cwd);

  const targets = resolveTargets(cwd);

  const entries = await resolveEntries({ patterns, inputDir, outputDir, cwd });

  return { entries, targets };
}
