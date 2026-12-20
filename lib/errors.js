export function usageError(message) {
  const error = new Error(message);
  error.code = 2;
  return error;
}

/**
 * Formats a lightningcss error or warning as `entry: message at file:line:col`.
 * Both carry a `loc`; warnings name their file in `loc.filename`.
 */
export function formatDiagnostic(entry, error, rel) {
  // File system errors (a missing @import, an unwritable output) spell their
  // path out in the message, absolute.
  const message =
    typeof error?.path === "string" ? error.message.replaceAll(error.path, rel(error.path)) : (error?.message ?? error);
  if (error?.loc) {
    const { filename, line, column } = error.loc;
    // bundleAsync errors report the failing file (which may be an imported
    // partial) in the top-level `fileName`, not in `loc.filename`.
    const file = error.fileName ?? filename ?? entry;
    return `${rel(entry)}: ${message} at ${rel(file)}:${line}:${column}`;
  }
  return `${rel(entry)}: ${message}`;
}
