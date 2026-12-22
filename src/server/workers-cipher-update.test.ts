import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// PLT-75 AC1. Node defaults to UTF-8 for strings, workerd needs the encoding.
// Resolve the receiver and argument types so aliases, nested calls and Buffer slices work.
test("Workers cipher and decipher updates specify an encoding unless the input is a Buffer", () => {
 const files = readdirSync("src", { recursive: true, encoding: "utf8" })
  .filter(path => /\.[cm]?[jt]sx?$/.test(path) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path))
  .map(path => "src/" + path).filter(path => {
   const source = readFileSync(path, "utf8");
   return /\.\s*update\s*\(/.test(source) && !/^\s*["']use client["']/.test(source);
  });
 const program = ts.createProgram(files, { types: ["node"], allowJs: true, strict: true, target: ts.ScriptTarget.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, paths: { "@/*": ["./src/*"] } });
 const checker = program.getTypeChecker();
 const missing: string[] = [];
 let checked = 0;
 for (const path of files) {
  const source = program.getSourceFile(path)!;
  function visit(node: ts.Node) {
   if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "update") {
    const receiver = node.expression.expression;
    const type = checker.typeToString(checker.getTypeAtLocation(receiver));
    if (/\b(?:Cipher|Decipher)\w*\b/.test(type) || /^(de)?cipher$/i.test(receiver.getText(source))) {
     checked++;
     const [data, encoding] = node.arguments;
     const buffer = data && checker.getTypeAtLocation(data).getSymbol()?.name === "Buffer";
     const inputEncoding = encoding && checker.getTypeAtLocation(encoding);
     if (!buffer && (!inputEncoding || inputEncoding.flags & ts.TypeFlags.Any || !checker.isTypeAssignableTo(inputEncoding, checker.getStringType()))) {
      missing.push(path + ":" + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1));
     }
    }
   }
   ts.forEachChild(node, visit);
  }
  visit(source);
 }
 assert.ok(checked >= 2, "cover both sealing and opening");
 assert.deepEqual(missing, []);
});
