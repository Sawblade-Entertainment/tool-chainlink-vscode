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

for (const [kind, story] of [["model", false], ["ui", false], ["ui", true], ["animate", false], ["texture", false], ["vfx", false]]) {
  test(`preview page for ${kind}${story ? " story" : ""} has a script that parses`, () => {
    const html = previewHtml({}, kind, story);
    const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]));
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /id="warnings"/);
    assert.match(html, /id="errors"/);
    assert.equal(html.includes('id="time"'), story);
    assert.equal(html.includes('id="play"'), story || kind === "animate" || kind === "vfx");
    assert.equal(html.includes('id="length"'), story);
    assert.equal(html.includes('id="reset"'), kind === "model");
    assert.equal(html.includes('id="clip"'), kind === "animate");
    assert.equal(html.includes('data-group="swatches"'), kind === "texture");
    assert.equal(html.includes('id="flipbooks"'), kind === "vfx");
    // Each select and group the script reads is on the page.
    for (const id of html.match(/\$\("(\w+)"\)\.value/g)?.map((m) => /"(\w+)"/.exec(m)[1]) ?? []) {
      if (["time", "length", "rig", "clip", "scrub"].includes(id)) continue;
      const used = new RegExp(`case "${kind}":[^\\n]*\\$\\("${id}"\\)`).test(scripts[0]);
      if (used) assert.ok(html.includes(`id="${id}"`), `${kind} reads #${id}, which the page lacks`);
    }
  });
}

test("the animation page strips .clip.json and .rig.json from names in its lists", () => {
  const html = previewHtml({}, "animate", false);
  assert.ok(html.includes('n.replace(/\\.(clip|rig)\\.json$/i, "")'));
});

test("the popup bolds what an item is about", () => {
  const html = previewHtml({}, "model", false);
  const body = /function emphasize\(t\) \{([\s\S]*?)\n  \}/.exec(html)[1];
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const emphasize = new Function("esc", "t", body);
  assert.equal(emphasize(esc, "AtlasUVMarker: 3 edges <open>"), "<b>AtlasUVMarker:</b> 3 edges &lt;open&gt;");
  assert.equal(emphasize(esc, "Screen/AutoNeg is off the screen"), "<b>Screen/AutoNeg</b> is off the screen");
  assert.equal(emphasize(esc, "plain text"), "plain text");
});
