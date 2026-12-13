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

// The paths are worked out when the module loads, so point the home folder at the fixture first
// (os.homedir() reads HOME on macOS and Linux, USERPROFILE on Windows).
process.env.HOME = home;
process.env.USERPROFILE = home;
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

declare extern type Model extends Instance with
	PrimaryPart: BasePart?
end

declare extern type Player extends Instance with
	Character: Model?
	CharacterAdded: RBXScriptSignal<Model>
	UserId: number
end

declare extern type ServiceProvider extends Instance with
	function GetService(self, className: string): Instance
end

declare extern type DataModel extends ServiceProvider with
	JobId: string
	function GetService(self, service: "UserGameSettings"): UserGameSettings
end

declare extern type Workspace extends Model with
	Gravity: number
end

declare extern type RunService extends Instance with
	Heartbeat: RBXScriptSignal<number>
	function IsServer(self): boolean
	function SetKey(self, key: EnumKeyCode?): ()
end

declare extern type RBXScriptConnection with
	Connected: boolean
	function Disconnect(self): nil
end

declare extern type Enum with
	function GetEnumItems(self): { any }
end

declare extern type EnumItem with
	Name: string
	Value: number
end

declare extern type EnumKeyCode extends EnumItem with end
declare extern type EnumKeyCode_INTERNAL extends Enum with
	A: EnumKeyCode
	Space: EnumKeyCode
end

declare extern type Vector3 with
	Magnitude: number
	X: number
	function Dot(self, other: Vector3): number
	function __add(self, other: Vector3): Vector3
end

type ENUM_LIST = {
	KeyCode: EnumKeyCode_INTERNAL,
} & { GetEnums: (self: ENUM_LIST) -> { Enum } }
declare Enum: ENUM_LIST

export type RBXScriptSignal<T... = ...any> = {
    Wait: (self: RBXScriptSignal<T...>) -> T...,
    Connect: (self: RBXScriptSignal<T...>, callback: (T...) -> ()) -> RBXScriptConnection,
    Once: (self: RBXScriptSignal<T...>, callback: (T...) -> ()) -> RBXScriptConnection,
}

declare game: DataModel
declare workspace: Workspace

@[deprecated {use = "task.wait"}]
declare function wait(delay: number?): (number, number)
declare function tick(): number

declare task: {
    wait: (duration: number?) -> number,
    spawn: <A..., R...>(threadOrFunction: thread | (A...) -> R..., A...) -> thread,
}

declare Instance: {
	new: ((className: string, parent: Instance?) -> Instance),
}

declare Vector3: {
	zero: Vector3,
	new: ((x: number?, y: number?, z: number?) -> Vector3),
}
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

test("chains drill into members: signals, properties of properties, method results", () => {
  const hb = complete('local RunService = use "RunService"\nRunService.Heartbeat:');
  assert.deepEqual(hb.labels, ["Connect", "Once", "Wait"]);
  assert.equal(hb.item("Connect").label.detail, "(callback: (number) -> ())"); // the signal's arguments filled in
  assert.equal(hb.item("Connect").label.description, "RBXScriptSignal");
  assert.deepEqual(complete('local RunService = use "RunService"\nRunService.Heartbeat:Connect(function() end):').labels, ["Disconnect"]);
  assert.equal(complete('local RunService = use "RunService"\nRunService:Set').item("SetKey").label.detail, "(key: Enum.KeyCode?)");
  assert.ok(complete('local Players = use "Players"\nPlayers.LocalPlayer.Character.').labels.includes("PrimaryPart"));
  assert.ok(complete('local Players = use "Players"\nPlayers.LocalPlayer.CharacterAdded:Connect(function(c) end).').labels.includes("Connected"));
  assert.ok(complete("game:GetService(\"Players\").LocalPlayer.").labels.includes("UserId")); // GetService("X") gives X
  assert.ok(complete('Instance.new("Part").').labels.includes("Anchored"));
  assert.ok(complete("Vector3.new(1, 2, 3).").labels.includes("Magnitude"));
  assert.deepEqual(complete("Vector3.new(1, 2, 3):").labels, ["Dot"]); // not __add and other metamethods
});

test("locals assigned from chains and typed locals and parameters are followed", () => {
  assert.ok(complete('local Players = use "Players"\nlocal player = Players.LocalPlayer\nplayer.').labels.includes("UserId"));
  assert.ok(complete('local RunService = game:GetService("RunService")\nRunService.').labels.includes("Heartbeat"));
  assert.ok(complete("function mod:playerAdded(player: Player)\n\tplayer.Character.").labels.includes("PrimaryPart"));
  assert.ok(complete("local char: Model? = nil\nchar.").labels.includes("PrimaryPart"));
  assert.ok(complete("local key: Enum.KeyCode\nkey.").labels.includes("Name"));
  assert.equal(complete("local x = x.Parent\nx.").labels.length, 0); // no loop
});

test("globals: Enum, game, workspace, datatypes and libraries", () => {
  const e = complete("Enum.");
  assert.deepEqual(e.labels, ["KeyCode"]);
  assert.equal(e.item("KeyCode").kind, "Enum");
  assert.deepEqual(complete("Enum:").labels, ["GetEnums"]);
  const kc = complete("Enum.KeyCode.");
  assert.deepEqual(kc.labels, ["A", "Space"]);
  assert.equal(kc.item("Space").kind, "EnumMember");
  assert.equal(kc.item("Space").label.description, "Enum.KeyCode");
  assert.match(kc.item("Space").documentation.value, /enums\/KeyCode/);
  assert.deepEqual(complete("Enum.KeyCode:").labels, ["GetEnumItems"]);
  assert.deepEqual(complete("Enum.KeyCode.Space.").labels, ["Name", "Value"]);
  assert.ok(complete("game.").labels.includes("JobId"));
  assert.ok(complete("workspace.").labels.includes("Gravity") && complete("workspace.").labels.includes("PrimaryPart"));
  assert.deepEqual(complete("task.").labels, ["spawn", "wait"]);
  assert.deepEqual(complete("Vector3.").labels, ["new", "zero"]);
  assert.ok(complete("math.").labels.includes("clamp")); // Luau's own libraries are built in
  assert.equal(complete("math.").item("clamp").label.detail, "(x: number, min: number, max: number)");
  assert.ok(complete("string.").labels.includes("format"));
});

test("plain words offer locals, functions and globals, but not when naming something", () => {
  const r = complete('local Players = use "Players"\nlocal function helper() end\nlocal x = ');
  for (const name of ["Players", "helper", "Enum", "game", "workspace", "task", "math", "Vector3", "tick", "use"]) {
    assert.ok(r.labels.includes(name), name);
  }
  assert.ok(!r.labels.includes("wait")); // deprecated
  assert.equal(r.item("Players").label.description, 'use "Players"');
  assert.equal(complete("local na").labels.length, 0);
  assert.equal(complete("local function na").labels.length, 0);
  assert.ok(complete("for _, p in pa").labels.includes("pairs"));
});

test("other dotted names are left to the editor", () => {
  assert.equal(complete("local t = {}\nt.").labels.length, 0);
  assert.equal(complete('local Players = use "Players"\nlocal s = "Players.').labels.length, 0);
  assert.equal(complete('local Players = use "Players"\n-- Players.').labels.length, 0);
});
