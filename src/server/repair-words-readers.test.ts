import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import list from "./repair-words-readers.json";

// VEN-01: every place in src/ that reads a repair's title, text, shared text or photos is on the reviewed list
// (repair-words-readers.json), and nothing else is. The database's own functions: repair-words-readers.integration.test.ts.
type Entry = { gives: string; who: string; check: string; off: string; test: string };
const database = list.database as Record<string, Entry>, source = list.source as Record<string, Entry>, out = list.out as Record<string, Entry>;
/** Database functions that give words, photos or a whole job row. Whoever calls one is a reader too. */
const giving = Object.keys(database).filter(name => database[name].gives !== "none");

function reads(sql: string): boolean {
  const text = sql.replace(/--.*$/gm, "").replace(/count\(\*\)/gi, "");
  return /shared_description|ticket_attachments|repair_vendor_job_shared_photos|\bt\.title\b/.test(text)
    || (/maintenance_tickets/.test(text) && /\b(?:title|description)\b|\*|to_jsonb?\(\w+\)|row_to_json/.test(text))
    || (/repair_vendor_jobs/.test(text) && /\bj\.\*|SELECT\s+\*|to_jsonb?\(\w+\)|row_to_json/i.test(text))
    || giving.some(name => new RegExp(`${name.replace(".", "\\.")}\\b`).test(text));
}
/** The top-level declarations of one file whose SQL reads those columns. */
function readers(file: string, text: string): string[] {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return tree.statements.flatMap(statement => {
    let found = false;
    const visit = (node: ts.Node) => {
      if (found || ts.isImportDeclaration(node)) return;
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)
        || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) found = reads(node.getText());
      if (!found) ts.forEachChild(node, visit);
    };
    visit(statement);
    if (!found) return [];
    const name = ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(d => d.name.getText()).join(",")
      : (statement as ts.Statement & { name?: ts.Identifier }).name?.text ?? ts.SyntaxKind[statement.kind];
    return [`${file}#${name}`];
  });
}

test("VEN-01: each reader of a repair's words or photos in src/ is on the reviewed list", () => {
  const found = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter(name => /\.tsx?$/.test(name) && !/\.(?:test|d)\.tsx?$/.test(name) && !/(?:^|\/)(?:seed|test-)[^/]*$|-fixture\.ts$/.test(name))
    .flatMap(name => readers(`src/${name}`, readFileSync(`src/${name}`, "utf8")));
  assert.deepEqual([...new Set(found)].sort(), Object.keys(source).sort(), "a new reader is added to repair-words-readers.json after a review; one that is gone leaves it");
});

test("VEN-01: a reader that is not on the list is found, also through a database function and a joined string", () => {
  const file = "src/new.ts";
  assert.deepEqual(readers(file, "export async function a(c) { return c.query(`SELECT x.title FROM maintenance_tickets x`); }"), [`${file}#a`]);
  assert.deepEqual(readers(file, "const B = 'SELECT shared_description' + ' FROM repair_vendor_jobs';"), [`${file}#B`]);
  assert.deepEqual(readers(file, "const c = db => db.query('SELECT j.* FROM repair_vendor_jobs j');"), [`${file}#c`]);
  assert.deepEqual(readers(file, "const d = db => db.query('SELECT app.b101_review($1,$2,$3,NULL)');"), [`${file}#d`]);
  assert.deepEqual(readers(file, "const e = db => db.query('SELECT count(*) FROM maintenance_tickets');"), []);
});

test("VEN-01: each entry says who reads, what checks it, what it gives without vendor_link, and which test covers it", () => {
  for (const [name, entry] of [...Object.entries(database), ...Object.entries(source), ...Object.entries(out)]) {
    for (const field of ["gives", "who", "check", "off", "test"] as const) assert.ok(entry[field], `${name}: ${field}`);
    assert.ok(existsSync(entry.test), `${name}: ${entry.test}`);
  }
});
