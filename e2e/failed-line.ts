import { basename } from "node:path";

/** For tests that keep page content out of their error text: the lines of the test file that led to the failure, outermost first, and nothing else. */
export function failedLine(error: unknown, file: string) {
  const stack = error instanceof Error ? error.stack ?? "" : "";
  const name = `/${basename(file)}:`;
  const lines = stack.split("\n").filter(line => /^\s+at /.test(line) && line.includes(name))
    .map(line => /^\d+/.exec(line.slice(line.indexOf(name) + name.length))?.[0]).filter(Boolean).reverse();
  return lines.length ? ` at line ${lines.join(" > ")}` : "";
}
