// Runs the real completion provider against a fixture ChainLink project, with a stand-in for the vscode API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "dist", "test-completion.js");
esbuild.buildSync({
  entryPoints: [join(here, "..", "src", "completion.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: out,
  alias: { vscode: join(here, "vscode-mock.cjs") },
  logLevel: "error",
});
const require = createRequire(import.meta.url);
const { MacroCompletionProvider } = require(out);
const mock = require("./vscode-mock.cjs");

// ---------- fixture project ----------

const root = mkdtempSync(join(tmpdir(), "chainlink-completion-"));
after(() => rmSync(root, { recursive: true, force: true }));
const write = (rel, text = "") => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
write("chain.toml", '[Package]\nName = "game"\n\n[Packages]\nrazorinput = "vibeonline/razorinput@0.1.7"\ndata = "vibeonline/razordata@0.1.4"\n');
write("server/DataService.luau", "function mod:init()\nend\n");
write("server/Other.luau");
write("server/Boot.server.luau");
write("client/InputController.luau");
write("shared/Config.luau");
write("shared/util/init.luau");
write("shared/lib/Math.luau");
write("shared/lib/Vec.luau");
write("assets/ui/icon.png", "png-bytes");
write("assets/sfx/hit.ogg", "ogg-bytes");
write("assets/notes.txt", "skip me");
const pngHash = createHash("sha256").update("png-bytes").digest("hex");
write("assets.lock.json", JSON.stringify({ "ui/icon.png": { id: "123", hash: pngHash, type: "Image" } }));
write(".luaurc", JSON.stringify({ aliases: { lib: "shared/lib" } }));

const projects = { forUri: () => ({ root, name: "game" }) };
const provider = new MacroCompletionProvider(projects);

/** Completes at the end of `line` (or at the `|` marker) in a file of the fixture. */
function complete(rel, line, fileText) {
  const cursor = line.includes("|") ? line.indexOf("|") : line.length;
  const text = line.replace("|", "");
  const doc = mock.makeDocument(join(root, rel), fileText ? `${fileText}\n${text}` : text);
  const lineNo = fileText ? fileText.split("\n").length : 0;
  const res = provider.provideCompletionItems(doc, new mock.Position(lineNo, cursor));
  const items = Array.isArray(res) ? res : (res?.items ?? []);
  return { items, list: res, labels: items.map((i) => (typeof i.label === "string" ? i.label : i.label.label)), insert: (label) => items.find((i) => (i.label.label ?? i.label) === label) };
}
const sorted = (items) => [...items].sort((a, b) => (a.sortText ?? "").localeCompare(b.sortText ?? "")).map((i) => i.label.label ?? i.label);

test('use "…" offers services, packages and path starters, preselecting the variable name', () => {
  const r = complete("server/Other.luau", 'local Players = use "');
  assert.ok(r.labels.includes("Players"));
  assert.ok(r.labels.includes("ReplicatedStorage"));
  assert.ok(r.labels.includes("razorinput"));
  assert.ok(r.labels.includes("razordata")); // synced by the last part of scope/name, not the chain.toml key
  assert.ok(!r.labels.includes("data"));
  assert.ok(r.labels.includes("./") && r.labels.includes("/"));
  assert.equal(sorted(r.items)[0], "Players");
  assert.equal(r.insert("Players").preselect, true);
  assert.equal(r.insert("Players").range.inserting.start.character, 21);
});

test('use "./" lists requireable siblings only', () => {
  const r = complete("server/DataService.luau", 'local Other = use "./');
  assert.deepEqual(r.labels.sort(), ["Other"]); // not itself, not the .server.luau Script
  assert.equal(r.insert("Other").insertText, "./Other");
  assert.equal(complete("shared/lib/Math.luau", 'local Config = use "../').labels.sort().join(","), "Config,lib,util");
});

test('use "/" walks ReplicatedStorage from the sync roots and packages', () => {
  assert.deepEqual(complete("server/Other.luau", 'local x = use "/').labels.sort(), ["packages", "shared"]);
  const shared = complete("server/Other.luau", 'local x = use "/shared/');
  assert.deepEqual(shared.labels.sort(), ["Config", "lib", "util"]);
  assert.equal(shared.insert("lib").insertText, "/shared/lib/"); // plain folder: keep going
  assert.equal(shared.insert("util").insertText, "/shared/util"); // folder with init.luau is a module
  assert.deepEqual(complete("server/Other.luau", 'local x = use "/shared/lib/').labels.sort(), ["Math", "Vec"]);
  assert.deepEqual(complete("server/Other.luau", 'local x = use "/packages/').labels.sort(), ["razordata", "razorinput"]);
  assert.equal(complete("server/Other.luau", 'local x = use "/shared/').list.isIncomplete, true);
});

test('use "@alias/" resolves .luaurc aliases', () => {
  assert.deepEqual(complete("server/Other.luau", 'local x = use "@').labels, ["@lib"]);
  assert.deepEqual(complete("server/Other.luau", 'local x = use "@lib/').labels.sort(), ["Math", "Vec"]);
});

test('new "…" offers creatable classes with common ones first', () => {
  const r = complete("server/Other.luau", 'local part = new "');
  assert.ok(r.labels.includes("Part") && r.labels.includes("Folder"));
  assert.ok(!r.labels.includes("Players")); // services can't be created
  assert.equal(sorted(r.items)[0], "Part"); // matches the variable name
});

test('asset "…" lists uploadable files with their upload state', () => {
  const r = complete("client/InputController.luau", 'img.Image = asset "');
  assert.deepEqual(r.labels.sort(), ["sfx/hit.ogg", "ui/icon.png"]); // notes.txt is skipped
  assert.equal(r.insert("ui/icon.png").detail, "rbxassetid://123");
  assert.match(r.insert("sfx/hit.ogg").detail, /Not uploaded/);
});

test("function mod: offers the hooks for the file's side, minus ones already written", () => {
  const server = complete("server/DataService.luau", "function mod:", "function mod:init()\nend");
  assert.ok(!server.labels.includes("init"));
  assert.ok(server.labels.includes("start") && server.labels.includes("playerAdded") && server.labels.includes("close"));
  assert.ok(!server.labels.includes("draw") && !server.labels.includes("input"));
  assert.equal(server.insert("playerAdded").insertText.value, "playerAdded(player: Player)\n\t$0\nend");

  const client = complete("client/InputController.luau", "function mod:");
  assert.ok(client.labels.includes("draw") && client.labels.includes("input") && client.labels.includes("init"));
  assert.ok(!client.labels.includes("playerAdded"));
  assert.equal(complete("client/InputController.luau", "function mod:dr|()").insert("draw").insertText, "draw"); // name only when the line goes on
});

test("mod. offers priority, and plain code offers the macro snippets", () => {
  assert.deepEqual(complete("server/Other.luau", "mod.").labels, ["priority"]);
  assert.deepEqual(complete("server/Other.luau", "local x = ").labels.slice(0, 3), ["use", "new", "asset"]);
  assert.equal(complete("server/Other.luau", 'print("use "').labels.length, 0);
  assert.equal(complete("server/Other.luau", 'local s = "hello').labels.length, 0);
});
