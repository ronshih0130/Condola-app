import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** The build turns a Markdown import into its text; plain Node can't. A test that needs it imports this file first. */
createRequire(import.meta.url).extensions[".md"] = (module, filename) => {
  module.exports = { __esModule: true, default: readFileSync(filename, "utf8") };
};
