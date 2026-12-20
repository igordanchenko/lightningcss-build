import browserslist from "browserslist";
import { browserslistToTargets } from "lightningcss";

import { usageError } from "./errors.js";

export function resolveTargets(cwd = process.cwd()) {
  try {
    return browserslistToTargets(browserslist(undefined, { path: cwd }));
  } catch (error) {
    // An unknown query or a conflicting/unreadable config is a project setup
    // problem found before anything is built, like a bad flag.
    if (error?.name === "BrowserslistError") throw usageError(error.message);
    throw error;
  }
}
