// Builds the blade preview's webview page for each kind of file and checks its script parses:
// the script lives in a TypeScript template string, where a lost backslash breaks it silently.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "dist", "test-blade.js");
esbuild.buildSync({
  entryPoints: [join(here, "..", "src", "blade.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: out,
  alias: { vscode: join(here, "vscode-mock.cjs") },
  logLevel: "error",
});
const { previewHtml } = createRequire(import.meta.url)(out);

for (const [kind, story] of [["model", false], ["ui", false], ["ui", true]]) {
  test(`preview page for ${kind}${story ? " story" : ""} has a script that parses`, () => {
    const html = previewHtml({}, kind, story);
    const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]));
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /id="warnings"/);
    assert.match(html, /id="errors"/);
    assert.equal(html.includes('id="time"'), story);
    assert.equal(html.includes('id="play"'), story);
    assert.equal(html.includes('id="length"'), story);
    assert.equal(html.includes('id="reset"'), kind === "model");
  });
}

test("the popup bolds what an item is about", () => {
  const html = previewHtml({}, "model", false);
  const body = /function emphasize\(t\) \{([\s\S]*?)\n  \}/.exec(html)[1];
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const emphasize = new Function("esc", "t", body);
  assert.equal(emphasize(esc, "AtlasUVMarker: 3 edges <open>"), "<b>AtlasUVMarker:</b> 3 edges &lt;open&gt;");
  assert.equal(emphasize(esc, "Screen/AutoNeg is off the screen"), "<b>Screen/AutoNeg</b> is off the screen");
  assert.equal(emphasize(esc, "plain text"), "plain text");
});
