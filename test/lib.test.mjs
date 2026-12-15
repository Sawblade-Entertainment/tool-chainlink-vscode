import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const lib = require("../dist/lib.js");

// Captured from `chainlink check --json` (chainlink v0.2.7).
const checkJson = `{
  "files": 3,
  "errors": 1,
  "warnings": 2,
  "diagnostics": [
    { "file": "shared/Bad.luau", "line": 1, "column": 1, "severity": "error", "code": "TypeError",
      "message": "Expected this to be 'number', but got 'string'", "source": "luau-lsp" },
    { "file": "shared/Bad.luau", "line": 1, "column": 7, "severity": "warning", "code": "LocalUnused",
      "message": "Variable 'x' is never used; prefix with '_' to silence", "source": "luau-lsp" },
    { "file": "server/A.luau", "line": 2, "column": 7, "severity": "warning", "code": "unused_variable",
      "message": "unused", "source": "selene" }
  ]
}`;

test("parseCheckOutput reads the check result and groups by file", () => {
  const res = lib.parseCheckOutput(checkJson);
  assert.equal(res.errors, 1);
  assert.equal(res.diagnostics.length, 3);
  assert.deepEqual(res.skipped, []);
  const groups = lib.groupByFile(res.diagnostics);
  assert.deepEqual([...groups.keys()], ["shared/Bad.luau", "server/A.luau"]);
  assert.equal(groups.get("shared/Bad.luau").length, 2);
});

test("parseCheckOutput rejects non-JSON output", () => {
  assert.throws(() => lib.parseCheckOutput("error: no chain.toml here"));
});

test("diagnosticCodeUrl links selene lints only", () => {
  assert.equal(lib.diagnosticCodeUrl({ source: "selene", code: "unused_variable" }), "https://kampfkarren.github.io/selene/lints/unused_variable.html");
  assert.equal(lib.diagnosticCodeUrl({ source: "luau-lsp", code: "TypeError" }), undefined);
});

test("parseStatusOutput and syncState", () => {
  const base = { sessionId: "s", seq: 14, pending: 0, reloading: false, warnings: [] };
  const synced = lib.parseStatusOutput(JSON.stringify({ ...base, inSync: true, clients: [{ connected: true, appliedSeq: 14, behind: 0 }] }));
  assert.equal(lib.syncState(synced).state, "synced");
  const waiting = lib.parseStatusOutput(JSON.stringify({ ...base, inSync: false, clients: [] }));
  assert.equal(lib.syncState(waiting).state, "waiting");
  const behind = lib.parseStatusOutput(JSON.stringify({ ...base, inSync: false, clients: [{ connected: true, appliedSeq: 10, behind: 4 }] }));
  assert.deepEqual(lib.syncState(behind), { state: "syncing", detail: "Studio is 4 change(s) behind" });
  const failing = lib.parseStatusOutput(JSON.stringify({ ...base, inSync: false, clients: [{ connected: true, appliedSeq: 10, behind: 4, error: "boom" }] }));
  assert.equal(lib.syncState(failing).state, "error");
  assert.equal(lib.parseStatusOutput("error: chainlink serve is not running on 127.0.0.1:8013"), undefined);
});

const toml = `[Package]
  Name = "proj"
  Version = "0.1.0"

[Tools]
  selene = "Kampfkarren/selene@0.32.0"
  lsp = "JohnnyMorganz/luau-lsp@1.40.0" # pinned

[Packages]
  razorinput = "vibeonline/razorinput@0.1.0"
  selene = "someone/selene@1.0.0"

[Roblox]
  UserId = 12345
`;

test("parseChainToml reads tools, packages and Roblox settings", () => {
  const c = lib.parseChainToml(toml);
  assert.equal(c.packageName, "proj");
  assert.deepEqual(c.tools.map((t) => [t.alias, t.repo, t.version]), [
    ["lsp", "JohnnyMorganz/luau-lsp", "1.40.0"],
    ["selene", "Kampfkarren/selene", "0.32.0"],
  ]);
  assert.equal(c.packages[0].alias, "razorinput");
  assert.equal(c.roblox.userId, 12345);
});

test("replaceSpecInToml edits only the entry in the right table, keeping comments", () => {
  const next = lib.replaceSpecInToml(toml, "tool", "lsp", "JohnnyMorganz/luau-lsp@1.41.0");
  assert.match(next, /lsp = "JohnnyMorganz\/luau-lsp@1\.41\.0" # pinned/);
  const pkg = lib.replaceSpecInToml(toml, "package", "selene", "someone/selene@2.0.0");
  assert.match(pkg, /selene = "Kampfkarren\/selene@0\.32\.0"/); // tool untouched
  assert.match(pkg, /selene = "someone\/selene@2\.0\.0"/);
  assert.equal(lib.replaceSpecInToml(toml, "tool", "missing", "a/b@1"), undefined);
});

test("defaultAlias matches what chainlink add uses as the key", () => {
  assert.equal(lib.defaultAlias("Kampfkarren/selene@0.32.0"), "selene");
  assert.equal(lib.defaultAlias("vibeonline/razorinput@0.1.0"), "razorinput");
  assert.equal(lib.defaultAlias("nope"), undefined);
});

test("version comparison", () => {
  assert.ok(lib.compareVersions("0.10.0", "0.9.0") > 0);
  assert.ok(lib.compareVersions("v1.2.0", "1.2.0") === 0);
  assert.ok(lib.compareVersions("1.0.0-beta", "1.0.0") < 0);
  assert.equal(lib.latestVersion(["0.1.0", "0.2.0-rc.1", "0.1.7"]), "0.1.7");
  assert.equal(lib.latestVersion(["0.1.0", "0.2.0-rc.1"], "0.2.0-beta"), "0.2.0-rc.1");
  assert.ok(lib.isNewer("v0.32.0", "v0.33.0"));
  assert.ok(!lib.isNewer("0.1.7", "0.1.7"));
});

test("asset types follow chainlink assets", () => {
  assert.equal(lib.assetTypeOf("ui/icon.png"), "Image");
  assert.equal(lib.assetTypeOf("sfx/hit.OGG"), "Audio");
  assert.equal(lib.assetTypeOf("animations/walk.rbxm"), "Animation");
  assert.equal(lib.assetTypeOf("props/walk.rbxm"), "Model");
  assert.equal(lib.assetTypeOf("readme.md"), undefined);
  assert.equal(lib.assetTypeOf("ui/.DS_Store"), undefined);
});

test("assetState compares the lock file hash and type", () => {
  const lock = {
    "a.png": { id: "1", hash: "h1", type: "Image" },
    "animations/walk.rbxm": { id: "2", hash: "h2", type: "Model" },
    "old.png": { id: "3", hash: "h3" },
  };
  assert.equal(lib.assetState("a.png", "h1", lock), "uploaded");
  assert.equal(lib.assetState("a.png", "zz", lock), "changed");
  assert.equal(lib.assetState("b.png", "h", lock), "new");
  assert.equal(lib.assetState("animations/walk.rbxm", "h2", lock), "changed"); // was uploaded as a Model
  assert.equal(lib.assetState("old.png", "h3", lock), "uploaded");
  assert.equal(lib.assetState("notes.txt", "h", lock), "unsupported");
});

// Captured from `chainlink assets --dry-run` (chainlink v0.2.7).
const dryRun = `warning: skipping assets/readme.md (not a type Roblox accepts)
Would upload assets/animations/walk.rbxm (Animation)
Would upload assets/spawn.png (Image)
Would upload assets/ui/icon.png (Image)
Would forget assets/gone.png
    Finished 3 to upload, 0 up to date
`;

test("parseAssetDryRun lists the planned uploads", () => {
  const plan = lib.parseAssetDryRun(dryRun);
  assert.deepEqual(plan.upload, ["assets/animations/walk.rbxm (Animation)", "assets/spawn.png (Image)", "assets/ui/icon.png (Image)"]);
  assert.deepEqual(plan.forget, ["assets/gone.png"]);
  assert.equal(plan.summary, "3 to upload, 0 up to date");
  assert.equal(lib.parseAssetDryRun("\x1b[1;36mWould upload\x1b[0m assets/x.png (Image)").upload[0], "assets/x.png (Image)");
});

test("assetProgressLine", () => {
  assert.equal(lib.assetProgressLine("   Uploaded assets/x.png rbxassetid://123"), "Uploaded assets/x.png rbxassetid://123");
  assert.equal(lib.assetProgressLine("warning: something"), undefined);
});

test("completionContext finds macro strings, hooks and mod members", () => {
  assert.deepEqual(lib.completionContext('local Players = use "Pl'), { kind: "macro", macro: "use", content: "Pl", contentStart: 21, variable: "Players" });
  assert.equal(lib.completionContext('x.Image = asset "ui/').content, "ui/");
  assert.equal(lib.completionContext("local p = new('Pa").macro, "new");
  assert.equal(lib.completionContext('local m = use("./ut').content, "./ut");
  assert.equal(lib.completionContext('Instance.new "Pa').kind, "none"); // a method's string, not the macro
  assert.equal(lib.completionContext('-- use "Pl').kind, "none");
  assert.equal(lib.completionContext('print("use "').kind, "none");
  assert.deepEqual(lib.completionContext("function mod:pl"), { kind: "lifecycle", typed: "pl", start: 13 });
  assert.deepEqual(lib.completionContext("mod.pri"), { kind: "modMember", typed: "pri", start: 4 });
  assert.deepEqual(lib.completionContext("local x = obj:Get"), { kind: "member", chain: "obj", op: ":", typed: "Get", start: 14 });
  assert.equal(lib.completionContext('x = game:GetService("Run Service").Heart').chain, 'game:GetService("Run Service")');
  assert.equal(lib.completionContext("return RunService.Heartbeat:").chain, "RunService.Heartbeat");
  assert.equal(lib.completionContext("foo(a, b.c.").chain, "b.c");
  assert.equal(lib.completionContext("function Foo.ba").kind, "none"); // declaring, not using
  assert.equal(lib.completionContext("x = 1.5").kind, "none");
  assert.equal(lib.completionContext("local x = us").kind, "code");
});

test("lifecycle helpers", () => {
  assert.deepEqual([...lib.definedHooks("function mod:init()\nend\nfunction mod : start() end")], ["init", "start"]);
  const roots = lib.parseRoots(undefined);
  assert.equal(lib.sideOf("client/InputController.luau", roots), "client");
  assert.equal(lib.sideOf("server/DataService.luau", roots), "server");
  assert.equal(lib.sideOf("shared/Config.luau", roots), undefined);
  const custom = lib.parseRoots('{"roots":[{"dir":"lib","target":"ReplicatedStorage.lib","package":true}]}');
  assert.deepEqual(custom, [{ dir: "lib", target: "ReplicatedStorage.lib", package: true }]);
  assert.equal(lib.parseRoots("not json"), lib.defaultRoots);
});

test("requireName and Roblox metadata", () => {
  assert.equal(lib.requireName("Config.luau", false), "Config");
  assert.equal(lib.requireName("data.json", false), "data");
  assert.equal(lib.requireName("Boot.server.luau", false), undefined);
  assert.equal(lib.requireName("init.luau", false), undefined);
  assert.equal(lib.requireName("utils", true), "utils");
  assert.equal(lib.requireName(".hidden", true), undefined);
  const meta = lib.parseRobloxMetadata('--#METADATA#{"CREATABLE_INSTANCES": ["Part"], "SERVICES": ["Players"]}');
  assert.deepEqual(meta, { services: ["Players"], creatable: ["Part"] });
  assert.equal(lib.parseRobloxMetadata("declare class X"), undefined);
});

test("chainlinkAssetName maps Node platform/arch to release assets", () => {
  assert.equal(lib.chainlinkAssetName("darwin", "arm64"), "chainlink-darwin-arm64");
  assert.equal(lib.chainlinkAssetName("darwin", "x64"), "chainlink-darwin-amd64");
  assert.equal(lib.chainlinkAssetName("linux", "arm64"), "chainlink-linux-arm64");
  assert.equal(lib.chainlinkAssetName("win32", "x64"), "chainlink-windows-amd64.exe");
  assert.equal(lib.chainlinkAssetName("win32", "arm64"), "chainlink-windows-arm64.exe");
  assert.equal(lib.chainlinkAssetName("freebsd", "x64"), undefined);
  assert.equal(lib.chainlinkAssetName("linux", "ia32"), undefined);
});

test("sha256FromDigest reads GitHub asset digests", () => {
  const hex = "a".repeat(64);
  assert.equal(lib.sha256FromDigest(`sha256:${hex}`), hex);
  assert.equal(lib.sha256FromDigest(`sha256:${hex.toUpperCase()}`), hex);
  assert.equal(lib.sha256FromDigest(null), undefined);
  assert.equal(lib.sha256FromDigest("sha512:abc"), undefined);
  assert.equal(lib.sha256FromDigest("sha256:short"), undefined);
});

test("findOnPath searches PATH like a shell", () => {
  const files = new Set(["/opt/bin/chainlink", "C:\\Tools\\chainlink.EXE"]);
  const isFile = (p) => files.has(p);
  assert.equal(lib.findOnPath("chainlink", { PATH: "/usr/bin::/opt/bin" }, "darwin", isFile), "/opt/bin/chainlink");
  assert.equal(lib.findOnPath("chainlink", { PATH: "/usr/bin" }, "linux", isFile), undefined);
  assert.equal(lib.findOnPath("chainlink", { Path: 'C:\\Windows;"C:\\Tools"', PATHEXT: ".COM;.EXE" }, "win32", isFile), "C:\\Tools\\chainlink.EXE");
  assert.equal(lib.findOnPath("chainlink", {}, "linux", isFile), undefined);
});

test("parseChainlinkVersion reads release versions only", () => {
  assert.equal(lib.parseChainlinkVersion("chainlink v0.2.7\n"), "v0.2.7");
  assert.equal(lib.parseChainlinkVersion("\u001b[1mchainlink v1.10.0\u001b[0m"), "v1.10.0");
  assert.equal(lib.parseChainlinkVersion("chainlink dev\n"), undefined);
  assert.equal(lib.parseChainlinkVersion("chainlink v0.2.2-3-gabc1234\n"), undefined);
  assert.equal(lib.parseChainlinkVersion("error: unknown command"), undefined);
  assert.ok(lib.isNewer("v0.2.7", "v0.2.10"));
  assert.ok(!lib.isNewer("v0.2.7", "v0.2.7"));
});

// ---------- blade ----------

test("projectUsesBlade finds blade in [Tools] by alias or repo", () => {
  const chain = (tools) => lib.parseChainToml(`[Tools]\n${tools}\n`);
  assert.equal(lib.projectUsesBlade(chain('blade = "Sawblade-Entertainment/blade@v0.1.1"')), true);
  assert.equal(lib.projectUsesBlade(chain('bld = "Sawblade-Entertainment/blade@v0.1.1"')), true);
  assert.equal(lib.projectUsesBlade(chain('selene = "Kampfkarren/selene@0.32.0"')), false);
  assert.equal(lib.projectUsesBlade(undefined), false);
});

test("bladeKindOf tells GUIs from models", () => {
  assert.equal(lib.bladeKindOf("/a/Rig.FBX"), "model");
  assert.equal(lib.bladeKindOf("/a/hud.rbxmx"), "ui");
  assert.equal(lib.bladeKindOf("/a/client/Hud.story.luau"), "ui");
  assert.equal(lib.bladeKindOf("/a/client/Hud.story.lua"), "ui");
  assert.equal(lib.bladeKindOf("/a/client/Hud.luau"), undefined);
  assert.equal(lib.bladeKindOf("/a/place.rbxl"), undefined);
});

test("bladeKindOf finds clips, rigs and specs where blade check looks", () => {
  assert.equal(lib.bladeKindOf("/g/art/Walk.clip.json"), "animate");
  assert.equal(lib.bladeKindOf("/g/art/Bulwark.rig.json"), "animate");
  assert.equal(lib.bladeKindOf("/g/art/rig.json"), "animate");
  assert.equal(lib.bladeKindOf("/g/tools/textures/floor.json"), "texture");
  assert.equal(lib.bladeKindOf("C:\\g\\tools\\vfx\\boom.json"), "vfx");
  assert.equal(lib.bladeKindOf("/g/tools/textures/old/floor.json"), undefined);
  assert.equal(lib.bladeKindOf("/g/art/Bulwark.json"), undefined);
  assert.equal(lib.bladeAnimateRole("/g/art/Walk.clip.json"), "clip");
  assert.equal(lib.bladeAnimateRole("/g/art/Walker.RIG.json"), "rig");
  assert.equal(lib.bladeAnimateRole("/g/art/walker.json"), undefined);
  assert.ok(lib.bladeOpensInPanel("/g/art/Walk.clip.json", "animate"));
  assert.ok(lib.bladeOpensInPanel("/g/Hud.story.luau", "ui"));
  assert.ok(!lib.bladeOpensInPanel("/g/hud.rbxmx", "ui"));
  assert.ok(!lib.bladeOpensInPanel("/g/rig.fbx", "model"));
});

test("bladeJsonKind tells a spec, rig or clip by its fields", () => {
  assert.deepEqual(lib.bladeJsonKind('{"studs": 4, "materials": {"planks": {}}}'), { kind: "texture" });
  assert.deepEqual(lib.bladeJsonKind('{"emitters": {"flash": {}}}'), { kind: "vfx" });
  assert.deepEqual(lib.bladeJsonKind('{"flipbooks": {"smoke": {}}}'), { kind: "vfx" });
  assert.deepEqual(lib.bladeJsonKind('{"model": "walker.fbx", "joints": {"Head": {"parent": "Torso"}}}'), { kind: "animate", role: "rig" });
  assert.deepEqual(lib.bladeJsonKind('{"loop": true, "joints": {"Head": [{"time": 0}]}}'), { kind: "animate", role: "clip" });
  assert.equal(lib.bladeJsonKind('{"name": "package"}'), undefined);
  assert.equal(lib.bladeJsonKind("[1, 2]"), undefined);
  assert.equal(lib.bladeJsonKind("{ not json"), undefined);
});

test("bladeAnimateArgs poses a rig at rest, by a clip, or at a player's frames", () => {
  const o = { view: "front", frames: 3, wire: false };
  assert.deepEqual(lib.bladeAnimateArgs("w.rig.json", undefined, "o.png", o), ["animate", "render", "w.rig.json", "-o", "o.png", "-json", "-view", "front"]);
  assert.deepEqual(lib.bladeAnimateArgs("w.rig.json", "walk.clip.json", "o.png", { ...o, view: "nope", wire: true }), [
    "animate", "render", "w.rig.json", "walk.clip.json", "-o", "o.png", "-json", "-view", "iso", "-frames", "3", "-wire",
  ]);
  assert.deepEqual(lib.bladeAnimateArgs("w.rig.json", "walk.clip.json", "o.png", o, { times: [0, 0.033], size: 360 }), [
    "animate", "render", "w.rig.json", "walk.clip.json", "-o", "o.png", "-json", "-view", "front", "-time", "0,0.033", "-size", "360",
  ]);
});

test("dropRepeatedWarnings drops a render's warnings a check already gave", () => {
  const check = ["the clip keys Tail, which the rig has no joint for, so it moves nothing in the game: rename the keys"];
  const render = ["the clip keys Tail, which the rig has no joint for, so it doesn't move (joints: Head)", "nothing to draw"];
  assert.deepEqual(lib.dropRepeatedWarnings(render, check), ["nothing to draw"]);
  assert.deepEqual(lib.dropRepeatedWarnings(render, []), render);
});

test("bladeAnimateFiles lists a folder's rigs and clips", () => {
  assert.deepEqual(lib.bladeAnimateFiles(["walk.clip.json", "Bulwark.rig.json", "Bulwark.fbx", "idle.clip.json", "rig.json"]), {
    rigs: ["Bulwark.rig.json", "rig.json"],
    clips: ["idle.clip.json", "walk.clip.json"],
  });
});

// Captured from `blade animate info RIG CLIP -json` (blade v0.2.18), trimmed.
test("parseBladeAnimateInfo sums up a clip, or a rig at rest", () => {
  const rig = {
    file: "anim/walker.rig.json", root: "Torso",
    joints: [{ name: "Head" }, { name: "LeftArm" }, { name: "LeftLeg" }, { name: "RightArm" }, { name: "RightLeg" }],
    meshes: [{}, {}, {}, {}, {}, {}], warnings: [],
  };
  const clip = {
    file: "anim/walk.clip.json", name: "Walk", source: "json", length: 1, loop: true, priority: "Movement", keys: 15,
    joints: [{}, {}, {}, {}, {}], markers: [{ time: 0, name: "Step" }, { time: 0.5, name: "Step" }], warnings: [{ kind: "x", message: "clip warning" }],
  };
  assert.deepEqual(lib.parseBladeAnimateInfo(JSON.stringify({ rig, clip })), {
    stats: "Walk  ·  1s  ·  loops  ·  Movement  ·  5 joints  ·  15 keys  ·  2 markers",
    warnings: ["clip warning"], problems: [], length: 1, loop: true,
  });
  assert.deepEqual(lib.parseBladeAnimateInfo(JSON.stringify({ rig })), {
    stats: "Rest pose  ·  5 joints  ·  6 meshes  ·  root Torso", warnings: [], problems: [],
  });
  assert.equal(lib.parseBladeAnimateInfo(JSON.stringify({ rig, clip: { ...clip, loop: false, length: 0.25, markers: [] } })).stats, "Walk  ·  0.25s  ·  plays once  ·  Movement  ·  5 joints  ·  15 keys");
});

// Captured from `blade animate check`, `blade texture check` and `blade vfx check` with -json (blade v0.2.18).
test("parseBladeCheckWarnings reads the messages of a check's warnings", () => {
  const animate = `{"rig":"anim/walker.rig.json","clip":"Faulty","length":1,"loop":true,"frames":33,"ok":false,"warnings":[{"kind":"missing_joint","joints":["Tail"],"message":"the clip keys Tail, which the rig has no joint for"},{"kind":"loop_seam","joints":["LeftLeg"],"time":1,"amount":20,"message":"the clip loops, but its last pose (at 1s) isn't its first"}],"notes":[]}`;
  assert.deepEqual(lib.parseBladeCheckWarnings(animate), ["the clip keys Tail, which the rig has no joint for", "the clip loops, but its last pose (at 1s) isn't its first"]);
  assert.throws(() => lib.parseBladeCheckWarnings("", `{"error":"read walk.clip.json: unexpected end of JSON input"}`), /unexpected end/);
});

test("parseBladeTextureCheck lists a spec's sets", () => {
  const out = `{"sets":[{"name":"flagstone","studs":4,"maps":[{"map":"color","width":1024,"height":1024,"mean":"#747560","uniform":false},{"map":"metalness","width":4,"height":4,"mean":0,"uniform":true}],"missing":[]},{"name":"planks","studs":4,"maps":[{"map":"color","width":1024,"height":1024}],"missing":["normal"]}],"ok":false,"warnings":[{"kind":"grey_metalness","set":"planks","map":"metalness","amount":1,"message":"planks's metalness map: it is 0.502 everywhere"}],"notes":[]}`;
  assert.deepEqual(lib.parseBladeTextureCheck(out), {
    stats: "2 sets: flagstone, planks  ·  4 studs a tile  ·  1024 px",
    warnings: ["planks's metalness map: it is 0.502 everywhere"],
    problems: ["planks: no normal map"],
  });
});

test("parseBladeVfxCheck says how long an effect lasts and what it fires", () => {
  const out = `{"effect":"explosion","duration":1.9,"emitters":[{"name":"flash","texture":"flash","layout":"Grid4x4","mode":"OneShot","particles":1,"peak":1},{"name":"smoke","texture":"smoke","layout":"Grid4x4","mode":"OneShot","particles":8,"peak":8}],"ok":true,"warnings":[],"notes":[]}`;
  assert.deepEqual(lib.parseBladeVfxCheck(out), { stats: "explosion  ·  1.9s  ·  2 emitters  ·  9 particles", warnings: [], problems: [], length: 1.9, loop: false });
});

test("bladeTextureArgs and bladeVfxArgs pass swatches, shading, backdrops and views", () => {
  assert.deepEqual(lib.bladeTextureArgs("t.json", "o.png", { swatches: ["sphere", "nope", "cube"], shading: "normal" }), [
    "texture", "render", "t.json", "-o", "o.png", "-json", "-size", "384", "-swatch", "sphere,cube", "-shading", "normal",
  ]);
  assert.deepEqual(lib.bladeTextureArgs("t.json", "o.png", { swatches: [], shading: "lit" }, 256), ["texture", "render", "t.json", "-o", "o.png", "-json", "-size", "256"]);
  const fx = { view: "side", backdrops: ["day"], flipbooks: false };
  assert.deepEqual(lib.bladeVfxArgs("fx.json", "o.png", fx), ["vfx", "render", "fx.json", "-o", "o.png", "-json", "-view", "side", "-backdrop", "day"]);
  assert.deepEqual(lib.bladeVfxArgs("fx.json", "o.png", { ...fx, flipbooks: true }), ["vfx", "render", "fx.json", "-o", "o.png", "-json", "-flipbooks"]);
  assert.deepEqual(lib.bladeVfxArgs("fx.json", "o.png", { ...fx, view: "?" }, { times: [0, 0.033], backdrop: "dark", size: 320 }), [
    "vfx", "render", "fx.json", "-o", "o.png", "-json", "-view", "front", "-backdrop", "dark", "-time", "0,0.033", "-size", "320",
  ]);
});

test("bladeStripPlan plays a looped clip without its end, and an effect to its end", () => {
  const loop = lib.bladeStripPlan(1, true, ["iso"], { fps: 30, workers: 2 });
  assert.equal(loop.times.length, 30);
  assert.equal(loop.times.at(-1), 0.967);
  assert.equal(loop.length, 1);
  assert.deepEqual(loop.tasks.flatMap((t) => t.times), loop.times);
  assert.equal(loop.tasks.length, 4);
  const once = lib.bladeStripPlan(1.9, false, ["dark", "day"], { fps: 30, workers: 2 });
  assert.equal(once.times.length, 58);
  assert.equal(once.times.at(-1), 1.9);
  assert.deepEqual([...new Set(once.tasks.map((t) => t.row))], ["dark", "day"]);
  assert.deepEqual(once.tasks.filter((t) => t.row === "day").flatMap((t) => t.times), once.times);
  // Long clips are cut short at maxFrames.
  const long = lib.bladeStripPlan(20, true, ["iso"], { fps: 30, maxFrames: 240 });
  assert.equal(long.times.length, 240);
  assert.equal(long.length, 7.967);
  assert.deepEqual(lib.bladeStripRects(3, 320), [[0, 0, 320, 320], [322, 0, 320, 320], [644, 0, 320, 320]]);
});

// Captured from `blade check -json` (blade v0.2.18), trimmed.
test("parseBladeCheck reads findings, and throws when there's nothing to check", () => {
  const out = `{"paths":["."],"checked":{"stories":0,"devices":5,"clips":2,"texture_specs":1,"texture_sets":0,"vfx_specs":1},"ok":false,"counts":{"stale":1,"warning":1},"findings":[{"level":"stale","check":"texture","files":["tools/textures/floor.json"],"message":"the maps of flagstone, planks (6 files) aren't built yet","command":"blade texture build tools/textures/floor.json"},{"level":"warning","check":"animate","files":["anim/faulty.clip.json"],"kind":"loop_seam","time":1,"message":"the clip loops, but its last pose isn't its first","command":"blade animate check anim/walker.rig.json anim/faulty.clip.json"},{"level":"warning","check":"ui","files":["client/Hud.story.luau"],"devices":["phone","console"],"message":"Hud/Buy is small"}]}`;
  const err = `{"error":"blade check failed on 1 finding(s): errors or stale files"}`;
  const r = lib.parseBladeCheck(out, err);
  assert.equal(r.ok, false);
  assert.deepEqual(r.counts, { stale: 1, warning: 1 });
  assert.equal(r.checked.clips, 2);
  assert.deepEqual(r.findings[0], {
    level: "stale", check: "texture", files: ["tools/textures/floor.json"], devices: [], kind: undefined, time: undefined,
    message: "the maps of flagstone, planks (6 files) aren't built yet", command: "blade texture build tools/textures/floor.json",
  });
  assert.equal(r.findings[1].time, 1);
  assert.deepEqual(r.findings[2].devices, ["phone", "console"]);
  assert.throws(() => lib.parseBladeCheck("", `{"error":"found nothing to check in .: blade check looks for Vide stories"}`), /found nothing to check/);
});

test("bladeCheckGroupOf says which check covers a saved file", () => {
  assert.equal(lib.bladeCheckGroupOf("client/Hud.story.luau"), "ui");
  assert.equal(lib.bladeCheckGroupOf("art/bulwark/Walk.clip.json"), "animate");
  assert.equal(lib.bladeCheckGroupOf("art/bulwark/Bulwark.rig.json"), "animate");
  assert.equal(lib.bladeCheckGroupOf("tools/textures/floor.json"), "texture");
  assert.equal(lib.bladeCheckGroupOf("assets/textures/floor/planks_color.png"), "texture");
  assert.equal(lib.bladeCheckGroupOf("tools\\vfx\\boom.json"), "vfx");
  assert.equal(lib.bladeCheckGroupOf("tools/prefabs/town.luau"), "world");
  assert.equal(lib.bladeCheckGroupOf("prefab/Town.rbxmx"), "world");
  assert.equal(lib.bladeCheckGroupOf("shared/Config.luau"), undefined);
  assert.equal(lib.bladeCheckGroupOf("tools/textures/lib/noise.json"), undefined);
});

test("splitBladeCommand splits a command blade printed, quotes and all", () => {
  assert.deepEqual(lib.splitBladeCommand("blade texture build tools/textures/floor.json"), ["blade", "texture", "build", "tools/textures/floor.json"]);
  assert.deepEqual(lib.splitBladeCommand("blade animate check rig.json 'my clips/walk.clip.json'"), ["blade", "animate", "check", "rig.json", "my clips/walk.clip.json"]);
  assert.deepEqual(lib.splitBladeCommand(`blade vfx build "it's \\"here\\".json"`), ["blade", "vfx", "build", 'it\'s "here".json']);
});

test("usedModulePaths finds module paths, not services, packages or comments", () => {
  const src = [
    'local Players = use "Players"',
    'local vide = use("vide")',
    'local Theme = use "./Theme"',
    "local Store = use '../state/Store'",
    'local Config = use "/shared/Config"',
    '-- local Old = use "./Old"',
    '--[[ use "./Older" ]]',
    'local Theme2 = use "./Theme"',
  ].join("\n");
  assert.deepEqual(lib.usedModulePaths(src), ["./Theme", "../state/Store", "/shared/Config"]);
});

test("resolveUsePath resolves relative paths, synced roots and init files", () => {
  // Native paths, as the extension passes them: on Windows these become D:\p\client\….
  const P = (p) => path.resolve(p);
  const files = new Set(["/p/client/ui/Theme.luau", "/p/client/state/Store.luau", "/p/shared/Config.luau", "/p/shared/Sim/init.luau"].map(P));
  const isFile = (f) => files.has(f);
  const roots = lib.parseRoots(undefined);
  const from = P("/p/client/ui/Hud.luau");
  const root = P("/p");
  assert.equal(lib.resolveUsePath("./Theme", from, root, roots, isFile), P("/p/client/ui/Theme.luau"));
  assert.equal(lib.resolveUsePath("../state/Store", from, root, roots, isFile), P("/p/client/state/Store.luau"));
  assert.equal(lib.resolveUsePath("/shared/Config", from, root, roots, isFile), P("/p/shared/Config.luau"));
  assert.equal(lib.resolveUsePath("/shared/Sim", from, root, roots, isFile), P("/p/shared/Sim/init.luau"));
  assert.equal(lib.resolveUsePath("./Missing", from, root, roots, isFile), undefined);
  assert.equal(lib.resolveUsePath("/nowhere/X", from, root, roots, isFile), undefined);
});

test("storiesByModule finds the stories that draw a module, best first", () => {
  const graph = {
    "/ui/App.story.luau": ["/ui/Sample.luau"],
    "/ui/App.long.story.luau": ["/ui/Sample.luau"],
    "/ui/App.results.story.luau": ["/ui/Sample.luau"],
    "/ui/Hud.story.luau": ["/ui/Hud.luau"],
    "/ui/Sample.luau": ["/ui/App.luau"],
    "/ui/App.luau": ["/ui/Hud.luau", "/ui/Results.luau"],
    "/ui/Hud.luau": ["/ui/Theme.luau", "/ui/App.luau"], // cycles are fine
  };
  const stories = Object.keys(graph).filter((f) => f.endsWith(".story.luau"));
  const by = lib.storiesByModule(stories, (f) => graph[f] ?? []);
  assert.deepEqual(by.get("/ui/Hud.luau")[0], { story: "/ui/Hud.story.luau", via: [] });
  assert.deepEqual(by.get("/ui/Hud.luau")[1], { story: "/ui/App.story.luau", via: ["/ui/Sample.luau", "/ui/App.luau"] });
  assert.deepEqual(by.get("/ui/Results.luau").map((u) => u.story), [
    "/ui/App.results.story.luau",
    "/ui/App.story.luau",
    "/ui/Hud.story.luau",
    "/ui/App.long.story.luau",
  ]);
  assert.equal(by.get("/ui/Theme.luau").length, 4);
  assert.equal(by.has("/ui/App.story.luau"), false);
});

test("bladeUiArgs passes devices, boxes and story times", () => {
  assert.deepEqual(lib.bladeUiArgs("hud.rbxmx", "/t/o.png", { devices: [], boxes: false, time: "" }), ["ui", "render", "hud.rbxmx", "-o", "/t/o.png", "-json"]);
  assert.deepEqual(
    lib.bladeUiArgs("Hud.story.luau", "/t/o.png", { devices: ["phone", "bogus", "console"], boxes: true, time: "0, 0.1 x 0.25" }),
    ["ui", "render", "Hud.story.luau", "-o", "/t/o.png", "-json", "-device", "phone,console", "-boxes", "-time", "0,0.1,0.25"],
  );
  // -time is for stories only.
  assert.ok(!lib.bladeUiArgs("hud.rbxmx", "o.png", { devices: [], boxes: false, time: "1" }).includes("-time"));
});

test("parseBladeRender reads a filmstrip's panels in time order", () => {
  const r = lib.parseBladeRender(
    `{"output":"/t/a.png","width":1736,"height":458,"panels":[{"device":"phone","size":[844,390],"scale":1,"rect":[16,34,844,390],"origin":[0,0],"time":0},{"device":"phone","size":[844,390],"scale":1,"rect":[876,34,844,390],"origin":[0,0],"time":0.03},{"rect":"bogus"}],"warnings":[]}`,
  );
  assert.deepEqual(r.panels, [
    { device: "phone", rect: [16, 34, 844, 390], time: 0 },
    { device: "phone", rect: [876, 34, 844, 390], time: 0.03 },
  ]);
});

test("bladeAnimationPlan splits each device's frames into runs within a pixel budget", () => {
  const plan = lib.bladeAnimationPlan(["phone", "nope", "desktop"], 2, { fps: 30, workers: 4, pixelBudget: 32_000_000 });
  assert.equal(plan.times.length, 61);
  assert.equal(plan.times[0], 0);
  assert.equal(plan.times[1], 0.033);
  assert.equal(plan.times.at(-1), 2);
  // Every frame of every device, once, in order.
  for (const d of ["phone", "desktop"]) {
    const times = plan.tasks.filter((t) => t.device === d).flatMap((t) => t.times);
    assert.deepEqual(times, plan.times);
  }
  assert.ok(plan.tasks.length >= 4);
  // Same height on every device, and within the budget.
  for (const t of plan.tasks) {
    const [w, h] = lib.bladeDeviceSizes[t.device];
    assert.ok(Math.abs(t.scale * h - plan.height) < 1);
    assert.ok(t.scale * w > 0);
  }
  const pixels = plan.tasks.reduce((n, t) => n + t.times.length * (t.scale * lib.bladeDeviceSizes[t.device][0]) * (t.scale * lib.bladeDeviceSizes[t.device][1]), 0);
  assert.ok(pixels <= 32_000_000 * 1.01, `${pixels} pixels`);
  // Short animations are capped at blade's sheet height; no devices means blade's default three.
  assert.equal(lib.bladeAnimationPlan(["phone"], 1, { pixelBudget: 1e12 }).height, 540);
  assert.deepEqual([...new Set(lib.bladeAnimationPlan([], 1).tasks.map((t) => t.device))], ["desktop", "tablet", "phone"]);
});

test("bladeUiFrameArgs draws a run of frames on one device", () => {
  assert.deepEqual(
    lib.bladeUiFrameArgs("Hud.story.luau", "/t/f.png", { devices: [], boxes: true, time: "1", length: 2 }, { device: "phone", times: [0, 0.033], scale: 0.8 }),
    ["ui", "render", "Hud.story.luau", "-o", "/t/f.png", "-json", "-device", "phone", "-scale", "0.8", "-time", "0,0.033", "-boxes"],
  );
});

test("dedupeTimedWarnings keeps the first time each warning happens", () => {
  assert.deepEqual(
    lib.dedupeTimedWarnings(["at 0s: A is off", "at 0s: font missing", "at 0.5s: A is off", "at 0.5s: B spills", "font missing", "at 1s: B spills"]),
    ["at 0s: A is off", "at 0s: font missing", "at 0.5s: B spills"],
  );
});

test("bladeModelArgs passes views, shading, wire and size", () => {
  assert.deepEqual(lib.bladeModelArgs("rig.fbx", "o.png", { views: [], shading: "lit", wire: false, size: 512 }), ["model", "render", "rig.fbx", "-o", "o.png", "-json", "-size", "512"]);
  assert.deepEqual(
    lib.bladeModelArgs("rig.fbx", "o.png", { views: ["iso", "nope"], shading: "uv", wire: true, size: 0 }),
    ["model", "render", "rig.fbx", "-o", "o.png", "-json", "-view", "iso", "-shading", "uv", "-wire"],
  );
});

// Captured from `blade ui render … -json` and `blade model render … -json` (blade v0.1.1).
test("parseBladeRender reads a render and its warnings", () => {
  const ui = lib.parseBladeRender(
    `{"file":"fixtures/auto.rbxmx","output":"/t/ui.png","width":1728,"height":1164,"panels":[],"warnings":["Screen/AutoNeg is off the screen, at 100,450"]}`,
    "warning: Screen/AutoNeg is off the screen, at 100,450\n",
  );
  assert.deepEqual(ui, { output: "/t/ui.png", width: 1728, height: 1164, warnings: ["Screen/AutoNeg is off the screen, at 100,450"], renderer: undefined, panels: [] });
  const model = lib.parseBladeRender(`{"output":"/t/m.png","width":770,"height":770,"columns":2,"views":[],"renderer":"gpu","gpu":"Apple M2 (Metal)","warnings":[]}`);
  assert.equal(model.renderer, "Apple M2 (Metal)");
});

test("parseBladeRender throws blade's error", () => {
  assert.throws(() => lib.parseBladeRender(`{"error":"open nope.rbxmx: no such file or directory"}`), /open nope\.rbxmx/);
  // With -json, blade prints errors as JSON on stderr.
  assert.throws(() => lib.parseBladeRender("", `{"error":"open /nope.rbxmx: no such file or directory"}\n`), /^Error: open \/nope\.rbxmx: no such file or directory$/);
  assert.throws(() => lib.parseBladeRender("", "warning: x\nerror: lune not found\n"), /^Error: lune not found$/);
});

test("parseBladeModelInfo summarizes counts, size and surface problems", () => {
  const info = lib.parseBladeModelInfo(
    JSON.stringify({
      name: "SurvivorRig", units: "cm", triangles: 5821, vertices: 3083,
      bounds: { min: [-2, -3, -0.625], max: [2, 5.2, 0.625], size: [4, 8.2, 1.25] },
      meshes: [{}, {}], parts: [{}, {}, {}], warnings: [],
      check: { ok: false, problems: [{ kind: "open_edges", part: "AtlasUVMarker", count: 3, note: "3 edges with a face on one side only" }] },
    }),
  );
  assert.deepEqual(info, {
    triangles: 5821, vertices: 3083, parts: 3, size: [4, 8.2, 1.25], units: "cm",
    problems: ["AtlasUVMarker: 3 edges with a face on one side only"], warnings: [],
  });
});

test("bladeModelArgs renders one view from an orbit camera", () => {
  const opts = { views: ["front", "top"], shading: "lit", wire: false, size: 512 };
  assert.deepEqual(
    lib.bladeModelArgs("rig.fbx", "o.png", opts, { orbit: { yaw: -30, pitch: 20.04, zoom: 1.5 }, size: 320 }),
    ["model", "render", "rig.fbx", "-o", "o.png", "-json", "-view", "330:20", "-zoom", "1.5", "-size", "320"],
  );
  assert.deepEqual(lib.bladeModelArgs("rig.fbx", "o.png", opts, { orbit: { yaw: 45, pitch: 35, zoom: 1 } }).slice(6), ["-view", "45:35", "-size", "512"]);
});

test("normalizeOrbit keeps the camera in blade's range", () => {
  assert.deepEqual(lib.normalizeOrbit({ yaw: 725.06, pitch: 120, zoom: 50 }), { yaw: 5.1, pitch: 89, zoom: 20 });
  assert.deepEqual(lib.normalizeOrbit({ yaw: -0.01, pitch: -95, zoom: 0 }), { yaw: 0, pitch: -89, zoom: 0.2 });
  assert.deepEqual(lib.normalizeOrbit({ yaw: NaN, pitch: NaN, zoom: NaN }), { yaw: 45, pitch: 35, zoom: 1 });
});
