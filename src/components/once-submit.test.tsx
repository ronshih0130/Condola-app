import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OnceSubmit } from "./once-submit";

// The component file is compiled with the classic JSX runtime here.
(globalThis as { React?: typeof React }).React = React;

test("the button is off in the page the server sends, before it has an id for the press", () => {
  const html = renderToStaticMarkup(<form><OnceSubmit className="btn" label="新增" testId="save" /></form>);
  assert.match(html, /<input type="hidden"[^>]*name="requestId" value=""/);
  assert.match(html, /<button[^>]*disabled=""[^>]*>新增<\/button>/);
});
