import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** The build turns a Markdown import into its text; plain Node can't. A test that needs it imports this file first.
 * All `require`s share one list of loaders, so any path will do. Playwright has no import.meta. */
createRequire(`${process.cwd()}/package.json`).extensions[".md"] = (module, filename) => {
  module.exports = { __esModule: true, default: readFileSync(filename, "utf8") };
};
