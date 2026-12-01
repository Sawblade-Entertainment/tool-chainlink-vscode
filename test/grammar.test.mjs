// Tokenizes Luau with VS Code's own TextMate engine and checks the scopes of key tokens.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const vsctm = require("vscode-textmate");
const oniguruma = require("vscode-oniguruma");

const wasm = readFileSync(require.resolve("vscode-oniguruma/release/onig.wasm")).buffer;
await oniguruma.loadWASM(wasm);

const grammars = {
  "source.luau": new URL("../syntaxes/luau.tmLanguage.json", import.meta.url),
  "chainlink.macros.injection": new URL("../syntaxes/chainlink-macros.injection.tmLanguage.json", import.meta.url),
};

const registry = new vsctm.Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (p) => new oniguruma.OnigScanner(p),
    createOnigString: (s) => new oniguruma.OnigString(s),
  }),
  loadGrammar: async (scope) => {
    const url = grammars[scope];
    return url ? vsctm.parseRawGrammar(readFileSync(url, "utf8"), url.pathname) : null;
  },
});
const grammar = await registry.loadGrammar("source.luau");

/** Tokenizes source; returns [{ text, scopes }] per line. */
function tokenize(source) {
  let state = vsctm.INITIAL;
  return source.split("\n").map((line) => {
    const res = grammar.tokenizeLine(line, state);
    state = res.ruleStack;
    return res.tokens.map((t) => ({ text: line.slice(t.startIndex, t.endIndex), scopes: t.scopes }));
  });
}

/** Asserts that a token `text` on `line` (0-based) has a scope starting with `scope`. */
function expectScope(lines, line, text, scope) {
  const toks = lines[line].filter((t) => t.text.trim() === text);
  assert.ok(toks.length > 0, `no token "${text}" on line ${line}: ${JSON.stringify(lines[line].map((t) => t.text))}`);
  assert.ok(
    toks.some((tok) => tok.scopes.some((s) => s.startsWith(scope))),
    `"${text}" on line ${line} has ${toks.map((t) => t.scopes.join(" ")).join(" / ")}, expected ${scope}`,
  );
}

test("ChainLink macros", () => {
  const l = tokenize(
    [
      'local Players = use "Players"',
      'local razor = use "razorinput"',
      'local util = use "./util"',
      'local part = new "Part"',
      'image.Image = asset "ui/icon.png"',
      "local m = use script.Parent.Module",
    ].join("\n"),
  );
  expectScope(l, 0, "use", "keyword.control.import.use.chainlink");
  expectScope(l, 0, "Players", "support.class.service.chainlink");
  expectScope(l, 1, "razorinput", "entity.name.namespace.package.chainlink");
  expectScope(l, 2, "./util", "string.other.path.module.chainlink");
  expectScope(l, 3, "new", "keyword.operator.new.chainlink");
  expectScope(l, 3, "Part", "support.class.instance.chainlink");
  expectScope(l, 4, "asset", "keyword.control.import.asset.chainlink");
  expectScope(l, 4, "ui/icon.png", "string.other.path.asset.chainlink");
  expectScope(l, 5, "use", "keyword.control.import.use.chainlink");
});

test("macros are not matched as members or plain names", () => {
  const l = tokenize(['local p = Instance.new("Part")', "local use = 1", "local new = false"].join("\n"));
  expectScope(l, 0, "new", "entity.name.function.member.luau");
  expectScope(l, 1, "use", "variable.other.local.luau");
  expectScope(l, 2, "new", "variable.other.local.luau");
});

test("Services, lifecycle hooks and mod", () => {
  const l = tokenize(
    ["function mod:init()", "end", "function mod:playerAdded(player: Player)", "end", "mod.priority = 5", "function mod.reset() end", "function mod:helper() end"].join("\n"),
  );
  expectScope(l, 0, "mod", "variable.language.mod.chainlink");
  expectScope(l, 0, "init", "support.function.lifecycle.chainlink");
  expectScope(l, 2, "playerAdded", "support.function.lifecycle.chainlink");
  expectScope(l, 2, "player", "variable.parameter.luau");
  expectScope(l, 2, "Player", "entity.name.type.luau");
  expectScope(l, 4, "mod", "variable.language.mod.chainlink");
  expectScope(l, 4, "priority", "support.variable.property.chainlink");
  expectScope(l, 5, "reset", "entity.name.function.luau");
  expectScope(l, 6, "helper", "entity.name.function.luau");
  assert.ok(!l[6].find((t) => t.text === "helper").scopes.some((s) => s.includes("lifecycle")));
});

test("types", () => {
  const l = tokenize(
    [
      "export type State<T> = {",
      "  value: T,",
      "  read count: number?,",
      "  callback: (number, string) -> boolean,",
      "}",
      "local x: number = 5",
      "local t = (value :: any) :: { [string]: Vector3 }",
      "type Union = \"a\"",
      "  | \"b\"",
      "local after = 1",
      "local function add(a: number, b: number): number",
      "  return a + b",
      "end",
      "for i: number = 1, 10 do end",
    ].join("\n"),
  );
  expectScope(l, 0, "export", "storage.modifier.export.luau");
  expectScope(l, 0, "type", "storage.type.type.luau");
  expectScope(l, 0, "State", "entity.name.type.alias.luau");
  expectScope(l, 0, "T", "entity.name.type.parameter.luau");
  expectScope(l, 1, "value", "variable.other.property.luau");
  expectScope(l, 2, "read", "storage.modifier.access.luau");
  expectScope(l, 2, "number", "support.type.primitive.luau");
  expectScope(l, 3, "->", "keyword.operator.type.function.luau");
  expectScope(l, 3, "boolean", "support.type.primitive.luau");
  expectScope(l, 5, "number", "support.type.primitive.luau");
  expectScope(l, 5, "5", "constant.numeric");
  expectScope(l, 6, "any", "support.type.primitive.luau");
  expectScope(l, 6, "Vector3", "entity.name.type.luau");
  expectScope(l, 8, "|", "keyword.operator.type.luau");
  expectScope(l, 9, "after", "variable.other.local.luau"); // the type alias ended
  expectScope(l, 10, "add", "entity.name.function.luau");
  expectScope(l, 10, "a", "variable.parameter.luau");
  expectScope(l, 11, "return", "keyword.control.luau");
  expectScope(l, 13, "number", "support.type.primitive.luau");
  expectScope(l, 13, "do", "keyword.control.luau");
});

test("strings, comments, numbers and calls", () => {
  const l = tokenize(
    [
      "--!strict",
      "local s = `hello {name .. \"!\"} \\{x}`",
      "--[==[ block",
      "comment ]==] print(0xFF, 0b1010, 1_000.5e3)",
      "local a = obj:Method() .. b",
      "game:GetService(\"Players\").PlayerAdded:Connect(fn)",
      "task.wait(1); math.floor(2)",
      "@native function fast() end",
      "local str = [[multi",
      "line]]",
    ].join("\n"),
  );
  expectScope(l, 0, "strict", "keyword.other.directive.luau");
  expectScope(l, 1, "name", "meta.template.expression.luau");
  expectScope(l, 1, "..", "keyword.operator.concatenation.luau");
  expectScope(l, 1, "\\{", "constant.character.escape.luau");
  expectScope(l, 3, "print", "support.function.builtin.luau");
  expectScope(l, 3, "0xFF", "constant.numeric.hex.luau");
  expectScope(l, 3, "0b1010", "constant.numeric.binary.luau");
  expectScope(l, 3, "1_000.5e3", "constant.numeric.decimal.luau");
  expectScope(l, 4, "Method", "entity.name.function.method.luau");
  expectScope(l, 4, "..", "keyword.operator.concatenation.luau");
  expectScope(l, 4, "b", "variable.other.luau");
  expectScope(l, 5, "game", "support.class.roblox.luau");
  expectScope(l, 5, "GetService", "entity.name.function.method.luau");
  expectScope(l, 5, "PlayerAdded", "variable.other.property.luau");
  expectScope(l, 5, "Connect", "entity.name.function.method.luau");
  expectScope(l, 6, "wait", "support.function.library.luau");
  expectScope(l, 6, "floor", "support.function.library.luau");
  expectScope(l, 7, "native", "storage.modifier.attribute.luau");
  expectScope(l, 9, "line", "string.quoted.other.multiline.luau");
});

test("the injection grammar parses and targets Lua and Luau", () => {
  const inj = JSON.parse(readFileSync(grammars["chainlink.macros.injection"], "utf8"));
  assert.match(inj.injectionSelector, /source\.lua\b/);
  assert.ok(inj.repository.chainlink.patterns.length > 0);
});
