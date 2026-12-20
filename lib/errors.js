export function usageError(message) {
  const error = new Error(message);
  error.code = 2;
  return error;
}

export function formatBuildError(entry, error, rel = (p) => p) {
  if (error && typeof error === "object" && error.loc) {
    const { filename, line, column } = error.loc;
    // bundleAsync reports the failing file (which may be an imported partial)
    // in the top-level `fileName`, not in `loc.filename`.
    const file = error.fileName ?? filename ?? entry;
    return `${rel(entry)}: ${error.message} at ${rel(file)}:${line}:${column}`;
  }
  return `${rel(entry)}: ${error?.message ?? error}`;
}
