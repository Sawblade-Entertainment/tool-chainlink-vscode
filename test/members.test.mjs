// Member completions after `X.` / `X:` for locals assigned from `use` and `new`, against a fixture
// project and a fixture home folder (luau-lsp's Roblox types and an installed package).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "dist", "test-members.js");
esbuild.buildSync({
  entryPoints: [join(here, "..", "src", "completion.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: out,
  alias: { vscode: join(here, "vscode-mock.cjs") },
  logLevel: "error",
});

const base = mkdtempSync(join(tmpdir(), "chainlink-members-"));
after(() => rmSync(base, { recursive: true, force: true }));
const home = join(base, "home");
const root = join(base, "game");
const write = (dir, rel, text = "") => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};

// The paths are worked out when the module loads, so point HOME at the fixture first.
process.env.HOME = home;
const require = createRequire(import.meta.url);
const { MacroCompletionProvider } = require(out);
const mock = require("./vscode-mock.cjs");

write(home, ".chainlink/cache/luau-lsp/globalTypes.None.d.luau", `--#METADATA#{"SERVICES": ["Players"], "CREATABLE_INSTANCES": ["Part"]}
type ContentId = string

declare extern type Object with
	ClassName: string
	function IsA(self, className: string): boolean
end

declare extern type Instance extends Object with
	Name: string
	Parent: Instance?
	ChildAdded: RBXScriptSignal<Instance>
	function FindFirstChild(self, name: string, recursive: boolean?): Instance?
end

declare extern type Players extends Instance with
	@[deprecated {use = "Players:GetPlayers"}]
		function getPlayers(self): { Instance }
	LocalPlayer: Player
	PlayerAdded: RBXScriptSignal<Player>
	function GetPlayers(self): { Player }
end

declare extern type Part extends Instance with
	Anchored: boolean
end
`);

write(home, ".chainlink/packages/centau_vide/0.4.1/default.project.json", JSON.stringify({ name: "vide", tree: { $path: "src" } }));
write(home, ".chainlink/packages/centau_vide/0.4.1/src/init.luau", "local vide = require(script.lib)\n\nreturn vide\n");
write(home, ".chainlink/packages/centau_vide/0.4.1/src/lib.luau", `local source = require "./source"
local vide = {
    version = "0.4.1",
    source = source,
    -- Runs fn in a new scope.
    root = function(fn: () -> ()) end,
    nested = { a = 1, b = 2 },
}

return vide
`);
write(home, ".chainlink/packages/vibeonline_razorinput/0.1.7/src/init.luau", `local InputController = {}

function InputController.createAxis(up: string, down: string): { string }
	return { up, down }
end

function InputController:bindAction(action: any, ...: string)
end

return InputController
`);

write(root, "chain.toml", '[Package]\nName = "game"\n\n[Packages]\nvide = "centau/vide@0.4.1"\ninput = "vibeonline/razorinput@0.1.7"\n');
write(root, "server/CombatService.luau", `local Players = use "Players"

mod.priority = 2
mod.damage = 10

--- Deals damage to a player.
--- Returns the new health.
function mod:hit(player: Player, amount: number): number
	return 0
end

function mod.reset()
end

function mod:init()
end

function mod:playerAdded(player: Player)
end
`);
write(root, "server/Other.luau");
write(root, "shared/Config.luau", `-- comments with return Fake in them
local Config = {
	speed = 16,
	name = "x { y",
	greet = function(who: string) end,
}

Config.extra = true

return Config
`);
write(root, "shared/Util.luau", `return {
	clamp = function(x: number, lo: number, hi: number) end,
	PI = 3.14,
}
`);

const provider = new MacroCompletionProvider({ forUri: () => ({ root, name: "game" }) });

/** Completes at the end of the last line of `text`, in server/Other.luau unless given. */
function complete(text, rel = "server/Other.luau") {
  const lines = text.split("\n");
  const doc = mock.makeDocument(join(root, rel), text);
  const res = provider.provideCompletionItems(doc, new mock.Position(lines.length - 1, lines.at(-1).length));
  const items = Array.isArray(res) ? res : (res?.items ?? []);
  return {
    items,
    labels: items.map((i) => i.label.label ?? i.label).sort(),
    item: (label) => items.find((i) => (i.label.label ?? i.label) === label),
  };
}

test("a service local offers its properties and events after . and methods after :, inherited ones too", () => {
  const dot = complete('local Players = use "Players"\nPlayers.');
  assert.deepEqual(dot.labels, ["ChildAdded", "ClassName", "LocalPlayer", "Name", "Parent", "PlayerAdded"]);
  assert.equal(dot.item("PlayerAdded").kind, "Event");
  assert.equal(dot.item("LocalPlayer").label.detail, ": Player");
  assert.ok(dot.item("LocalPlayer").sortText < dot.item("Name").sortText); // own members before inherited

  const colon = complete('local Players = use "Players"\nPlayers:Get');
  assert.deepEqual(colon.labels, ["FindFirstChild", "GetPlayers", "IsA", "getPlayers"]);
  assert.equal(colon.item("FindFirstChild").label.detail, "(name: string, recursive: boolean?)");
  assert.deepEqual(colon.item("getPlayers").tags, [1]);
  assert.equal(colon.item("GetPlayers").range.start.character, "Players:".length);
});

test("a new local offers the members of its class", () => {
  assert.ok(complete('local part = new "Part"\npart.').labels.includes("Anchored"));
});

test("a module local offers what the module defines on the table it returns", () => {
  const cfg = complete('local Config = use "/shared/Config"\nConfig.');
  assert.deepEqual(cfg.labels, ["extra", "greet", "name", "speed"]);
  assert.equal(cfg.item("greet").label.detail, "(who: string)");
  assert.equal(cfg.item("speed").label.detail, " = 16");
  assert.equal(complete('local Config = use "../shared/Config"\nConfig.').labels.length, 4);
  assert.deepEqual(complete('local Util = use "/shared/Util"\nUtil.').labels, ["PI", "clamp"]);
});

test("a Service local offers its own functions, not the hooks the bootstrapper calls", () => {
  const colon = complete('local CombatService = use "./CombatService"\nCombatService:');
  assert.deepEqual(colon.labels, ["hit"]);
  assert.equal(colon.item("hit").label.detail, "(player: Player, amount: number)");
  assert.equal(colon.item("hit").documentation.value, "Deals damage to a player.\nReturns the new health.");
  assert.deepEqual(complete('local CombatService = use "./CombatService"\nCombatService.').labels, ["damage", "reset"]);
});

test("a package local offers the package's exports, following modules that return a require", () => {
  const input = complete('local input = use "razorinput"\ninput:');
  assert.deepEqual(input.labels, ["bindAction"]);
  assert.deepEqual(complete('local input = use "razorinput"\ninput.').labels, ["createAxis"]);
  const vide = complete('local vide = use "vide"\nvide.');
  assert.deepEqual(vide.labels, ["nested", "root", "source", "version"]);
  assert.equal(vide.item("root").documentation.value, "Runs fn in a new scope.");
});

test("other dotted names are left to the editor", () => {
  assert.equal(complete("local t = {}\nt.").labels.length, 0);
  assert.equal(complete('local Players = use "Players"\nlocal s = "Players.').labels.length, 0);
  assert.equal(complete('local Players = use "Players"\n-- Players.').labels.length, 0);
});
