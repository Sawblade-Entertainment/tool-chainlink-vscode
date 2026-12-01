// Generates the TextMate grammars in syntaxes/ (run by esbuild.mjs; the JSON is committed too).
// Regexes are written with String.raw so they read the same as in the grammar.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const r = String.raw;
const ident = r`[A-Za-z_][A-Za-z0-9_]*`;

/** Words that end a type annotation when they follow it on the same line. */
const typeStopWords = r`(?=\s*\b(?:and|or|then|do|in|end|else|elseif|return|local|if|for|while|repeat|until|function|break|continue)\b)`;

/** ChainLink bootstrapper hooks (`function mod:init()` etc.). */
const lifecycle = "init|start|step|beat|draw|input|playerAdded|playerRemoving|characterAdded|characterRemoving|close";

const robloxGlobals = [
  "game", "workspace", "script", "plugin", "shared", "Enum", "Instance", "Vector3", "Vector2", "Vector3int16", "Vector2int16",
  "CFrame", "Color3", "UDim", "UDim2", "BrickColor", "TweenInfo", "Ray", "Region3", "Region3int16", "Rect", "Random", "DateTime",
  "NumberSequence", "NumberSequenceKeypoint", "ColorSequence", "ColorSequenceKeypoint", "NumberRange", "PhysicalProperties",
  "RaycastParams", "OverlapParams", "Font", "Axes", "Faces", "PathWaypoint", "SharedTable", "Content", "RotationCurveKey", "FloatCurveKey",
];
const libraries = ["math", "string", "table", "task", "coroutine", "bit32", "utf8", "buffer", "debug", "os", "vector"];
const builtinFunctions = [
  "assert", "error", "warn", "print", "pcall", "xpcall", "require", "select", "type", "typeof", "tostring", "tonumber",
  "pairs", "ipairs", "next", "rawget", "rawset", "rawequal", "rawlen", "setmetatable", "getmetatable", "unpack",
  "tick", "time", "wait", "spawn", "delay", "elapsedTime", "gcinfo", "newproxy", "collectgarbage", "settings", "UserSettings",
];
const primitiveTypes = ["any", "boolean", "buffer", "never", "number", "string", "thread", "unknown", "vector", "userdata"];

// ---------- source.luau ----------

const luau = {
  $schema: "https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json",
  name: "Luau",
  scopeName: "source.luau",
  patterns: [{ include: "#shebang" }, { include: "#directive" }, { include: "#statements" }],
  repository: {
    shebang: {
      match: r`\A(#!).*$`,
      name: "comment.line.shebang.luau",
      captures: { 1: { name: "punctuation.definition.comment.luau" } },
    },
    directive: {
      // --!strict, --!native, --!optimize 2 (ChainLink adds these itself, but files may still have them)
      match: r`^\s*(--!)(${ident})(.*)$`,
      name: "comment.line.directive.luau",
      captures: {
        1: { name: "punctuation.definition.directive.luau" },
        2: { name: "keyword.other.directive.luau" },
        3: { name: "constant.other.directive-value.luau" },
      },
    },
    statements: {
      patterns: [
        { include: "#comments" },
        { include: "#type-alias" },
        { include: "#function" },
        { include: "#local" },
        { include: "#for" },
        { include: "#expressions" },
      ],
    },
    expressions: {
      patterns: [
        { include: "#comments" },
        { include: "#strings" },
        { include: "#numbers" },
        { include: "#chainlink" },
        { include: "#function" },
        { include: "#cast" },
        { include: "#attribute" },
        { include: "#keywords" },
        { include: "#builtins" },
        { include: "#calls" },
        { include: "#members" },
        { include: "#table" },
        { include: "#parens" },
        { include: "#brackets" },
        { include: "#operators" },
        { include: "#identifiers" },
      ],
    },

    // ----- comments -----
    comments: {
      patterns: [
        {
          begin: r`--\[(=*)\[`,
          end: r`\]\1\]`,
          name: "comment.block.luau",
          beginCaptures: { 0: { name: "punctuation.definition.comment.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.comment.end.luau" } },
        },
        { include: "#directive" },
        {
          match: r`(---)(.*)$`,
          name: "comment.line.documentation.luau",
          captures: { 1: { name: "punctuation.definition.comment.luau" }, 2: { patterns: [{ include: "#doc-tags" }] } },
        },
        {
          match: r`(--)(.*)$`,
          name: "comment.line.double-dash.luau",
          captures: { 1: { name: "punctuation.definition.comment.luau" } },
        },
      ],
    },
    "doc-tags": {
      match: r`(?<=\s|^)(@${ident})`,
      captures: { 1: { name: "storage.type.class.doc.luau" } },
    },

    // ----- literals -----
    strings: {
      patterns: [
        {
          begin: '"',
          end: r`"|(?<!\\)$`,
          name: "string.quoted.double.luau",
          beginCaptures: { 0: { name: "punctuation.definition.string.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.string.end.luau" } },
          patterns: [{ include: "#string-escapes" }],
        },
        {
          begin: "'",
          end: r`'|(?<!\\)$`,
          name: "string.quoted.single.luau",
          beginCaptures: { 0: { name: "punctuation.definition.string.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.string.end.luau" } },
          patterns: [{ include: "#string-escapes" }],
        },
        {
          begin: r`\[(=*)\[`,
          end: r`\]\1\]`,
          name: "string.quoted.other.multiline.luau",
          beginCaptures: { 0: { name: "punctuation.definition.string.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.string.end.luau" } },
        },
        {
          begin: "`",
          end: "`",
          name: "string.interpolated.luau",
          beginCaptures: { 0: { name: "punctuation.definition.string.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.string.end.luau" } },
          patterns: [
            { match: r`\\[{}` + "`" + r`]`, name: "constant.character.escape.luau" },
            { include: "#string-escapes" },
            {
              begin: r`\{`,
              end: r`\}`,
              name: "meta.template.expression.luau",
              contentName: "meta.embedded.line.luau",
              beginCaptures: { 0: { name: "punctuation.definition.interpolation.begin.luau" } },
              endCaptures: { 0: { name: "punctuation.definition.interpolation.end.luau" } },
              patterns: [{ include: "#expressions" }],
            },
          ],
        },
      ],
    },
    "string-escapes": {
      patterns: [
        { match: r`\\(?:[abfnrtvz\\"'\n]|x\h{2}|u\{\h+\}|\d{1,3})`, name: "constant.character.escape.luau" },
        { match: r`\\.`, name: "invalid.illegal.character.escape.luau" },
      ],
    },
    numbers: {
      patterns: [
        { match: r`\b0[xX][\h_]+\b`, name: "constant.numeric.hex.luau" },
        { match: r`\b0[bB][01_]+\b`, name: "constant.numeric.binary.luau" },
        { match: r`(?:\b\d[\d_]*(?:\.(?!\.)[\d_]*)?|(?<!\.)\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?\b`, name: "constant.numeric.decimal.luau" },
      ],
    },

    // ----- keywords and names -----
    keywords: {
      patterns: [
        { match: r`\b(?:break|continue|do|else|elseif|end|for|if|in|repeat|return|then|until|while)\b`, name: "keyword.control.luau" },
        { match: r`\blocal\b`, name: "storage.modifier.local.luau" },
        { match: r`\b(?:and|or|not)\b`, name: "keyword.operator.logical.luau" },
        { match: r`\b(?:true|false)\b`, name: "constant.language.boolean.luau" },
        { match: r`\bnil\b`, name: "constant.language.nil.luau" },
        { match: r`\.\.\.`, name: "variable.language.varargs.luau" },
        { match: r`\bself\b`, name: "variable.language.self.luau" },
        { match: r`\bexport\b(?=\s+type\b)`, name: "storage.modifier.export.luau" },
      ],
    },
    builtins: {
      patterns: [
        { match: r`(?<![.:])\b(?:${builtinFunctions.join("|")})\b(?=\s*[("'` + "`" + r`{])`, name: "support.function.builtin.luau" },
        {
          match: r`(?<![.:])\b(${libraries.join("|")})(\.)(${ident})\b`,
          captures: {
            1: { name: "support.constant.library.luau" },
            2: { name: "punctuation.accessor.luau" },
            3: { name: "support.function.library.luau" },
          },
        },
        { match: r`(?<![.:])\b(?:${robloxGlobals.join("|")})\b`, name: "support.class.roblox.luau" },
        { match: r`(?<![.:])\b_G\b|\b_VERSION\b`, name: "support.constant.luau" },
      ],
    },
    calls: {
      patterns: [
        {
          match: r`(:)\s*(${ident})(?=\s*(?:[("'{` + "`" + r`]|\[=*\[))`,
          captures: { 1: { name: "punctuation.accessor.method.luau" }, 2: { name: "entity.name.function.method.luau" } },
        },
        {
          match: r`(?<!\.)(\.)(?!\.)\s*(${ident})(?=\s*(?:[("'{` + "`" + r`]|\[=*\[))`,
          captures: { 1: { name: "punctuation.accessor.luau" }, 2: { name: "entity.name.function.member.luau" } },
        },
        { match: r`\b${ident}(?=\s*(?:[("'{` + "`" + r`]|\[=*\[))`, name: "entity.name.function.call.luau" },
      ],
    },
    members: {
      patterns: [
        {
          match: r`(?<!\.)(\.)(?!\.)\s*([A-Z][A-Z0-9_]*)\b(?![a-z])`,
          captures: { 1: { name: "punctuation.accessor.luau" }, 2: { name: "variable.other.constant.property.luau" } },
        },
        {
          match: r`(?<!\.)(\.)(?!\.)\s*(${ident})`,
          captures: { 1: { name: "punctuation.accessor.luau" }, 2: { name: "variable.other.property.luau" } },
        },
      ],
    },
    identifiers: {
      patterns: [
        { match: r`\b[A-Z][A-Z0-9_]+\b`, name: "variable.other.constant.luau" },
        { match: r`\b${ident}\b`, name: "variable.other.luau" },
      ],
    },
    operators: {
      patterns: [
        { match: r`==|~=|<=|>=`, name: "keyword.operator.comparison.luau" },
        { match: r`(?://|\.\.|[+\-*/%^])=`, name: "keyword.operator.assignment.compound.luau" },
        { match: r`\.\.`, name: "keyword.operator.concatenation.luau" },
        { match: r`//|[+\-*/%^]`, name: "keyword.operator.arithmetic.luau" },
        { match: r`#`, name: "keyword.operator.length.luau" },
        { match: r`[<>]`, name: "keyword.operator.comparison.luau" },
        { match: r`=`, name: "keyword.operator.assignment.luau" },
        { match: r`,`, name: "punctuation.separator.comma.luau" },
        { match: r`;`, name: "punctuation.terminator.statement.luau" },
        { match: r`:`, name: "punctuation.separator.colon.luau" },
        { match: r`\.`, name: "punctuation.accessor.luau" },
      ],
    },
    attribute: {
      match: r`(@)(${ident})`,
      name: "meta.attribute.luau",
      captures: { 1: { name: "punctuation.definition.attribute.luau" }, 2: { name: "storage.modifier.attribute.luau" } },
    },
    table: {
      begin: r`\{`,
      end: r`\}`,
      name: "meta.table.luau",
      beginCaptures: { 0: { name: "punctuation.section.table.begin.luau" } },
      endCaptures: { 0: { name: "punctuation.section.table.end.luau" } },
      patterns: [
        {
          match: r`\b(${ident})\s*(=)(?!=)`,
          captures: { 1: { name: "variable.other.property.key.luau" }, 2: { name: "keyword.operator.assignment.luau" } },
        },
        { include: "#statements" },
      ],
    },
    parens: {
      begin: r`\(`,
      end: r`\)`,
      beginCaptures: { 0: { name: "punctuation.section.parens.begin.luau" } },
      endCaptures: { 0: { name: "punctuation.section.parens.end.luau" } },
      patterns: [{ include: "#statements" }],
    },
    brackets: {
      begin: r`\[(?!=*\[)`,
      end: r`\]`,
      beginCaptures: { 0: { name: "punctuation.section.brackets.begin.luau" } },
      endCaptures: { 0: { name: "punctuation.section.brackets.end.luau" } },
      patterns: [{ include: "#statements" }],
    },

    // ----- declarations -----
    local: {
      // local a: number, b <const> = ...
      begin: r`\b(local)\b(?!\s+function\b)`,
      end: r`(?==)|(?=;)|$`,
      beginCaptures: { 1: { name: "storage.modifier.local.luau" } },
      patterns: [
        { include: "#comments" },
        { match: r`(<)\s*(const|close)\s*(>)`, captures: { 1: { name: "punctuation.definition.attribute.luau" }, 2: { name: "storage.modifier.attribute.luau" }, 3: { name: "punctuation.definition.attribute.luau" } } },
        { include: "#type-annotation" },
        { match: r`\b${ident}\b`, name: "variable.other.local.luau" },
        { match: ",", name: "punctuation.separator.comma.luau" },
      ],
    },
    for: {
      // for i: number = 1, 10 do / for key: string, value in pairs(t) do
      begin: r`\b(for)\b`,
      end: r`(?==)|(?=\bin\b)|$`,
      beginCaptures: { 1: { name: "keyword.control.luau" } },
      patterns: [
        { include: "#type-annotation" },
        { match: r`\b${ident}\b`, name: "variable.other.local.luau" },
        { match: ",", name: "punctuation.separator.comma.luau" },
      ],
    },
    function: {
      // [local] function a.b:c<T>(x: T, ...: any): R
      begin: r`\b(?:(local)\s+)?(function)\b(?:\s+((?:${ident}\s*[.:]\s*)*)(${ident}))?`,
      end: r`(?<=\))(?!\s*:)|$`,
      beginCaptures: {
        1: { name: "storage.modifier.local.luau" },
        2: { name: "storage.type.function.luau keyword.declaration.function.luau" },
        3: { patterns: [{ include: "#function-name-prefix" }] },
        4: { name: "entity.name.function.luau" },
      },
      name: "meta.function.luau",
      patterns: [
        { include: "#comments" },
        { include: "#generic-parameters" },
        {
          begin: r`\(`,
          end: r`\)`,
          name: "meta.parameters.luau",
          beginCaptures: { 0: { name: "punctuation.definition.parameters.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.parameters.end.luau" } },
          patterns: [
            { include: "#comments" },
            { match: r`\.\.\.`, name: "variable.parameter.varargs.luau" },
            { match: r`\bself\b`, name: "variable.language.self.luau" },
            { match: r`\b${ident}\b`, name: "variable.parameter.luau" },
            { match: ",", name: "punctuation.separator.parameter.luau" },
            {
              begin: r`(:)`,
              end: r`(?=[,)])`,
              beginCaptures: { 1: { name: "punctuation.separator.type.luau" } },
              name: "meta.type.annotation.luau",
              patterns: [{ include: "#type" }],
            },
          ],
        },
        {
          // return type
          begin: r`(?<=\))\s*(:)`,
          end: r`(?=[;=]|$)|${typeStopWords}`,
          beginCaptures: { 1: { name: "punctuation.separator.type.luau" } },
          name: "meta.type.annotation.return.luau",
          patterns: [{ include: "#type" }],
        },
      ],
    },
    "function-name-prefix": {
      patterns: [
        { match: r`\bmod\b`, name: "variable.language.mod.chainlink" },
        { match: r`\bself\b`, name: "variable.language.self.luau" },
        { match: r`[.:]`, name: "punctuation.accessor.luau" },
        { match: r`\b${ident}\b`, name: "entity.name.namespace.luau" },
      ],
    },
    "generic-parameters": {
      begin: "<",
      end: ">",
      name: "meta.type.parameters.luau",
      beginCaptures: { 0: { name: "punctuation.definition.typeparameters.begin.luau" } },
      endCaptures: { 0: { name: "punctuation.definition.typeparameters.end.luau" } },
      patterns: [
        { match: r`\.\.\.`, name: "keyword.operator.variadic.luau" },
        { match: r`\b${ident}\b`, name: "entity.name.type.parameter.luau" },
        { match: ",", name: "punctuation.separator.comma.luau" },
        { begin: "=", end: r`(?=[,>])`, beginCaptures: { 0: { name: "keyword.operator.assignment.luau" } }, patterns: [{ include: "#type" }] },
      ],
    },
    "type-alias": {
      // [export] type Name<T> = ...   (continues onto following lines that start with | or &)
      begin: r`^\s*(?:(export)\s+)?(type)\s+(?!function\b)(${ident})`,
      end: r`^(?!\s*[|&])`,
      name: "meta.type.declaration.luau",
      beginCaptures: {
        1: { name: "storage.modifier.export.luau" },
        2: { name: "storage.type.type.luau" },
        3: { name: "entity.name.type.alias.luau" },
      },
      patterns: [
        { include: "#comments" },
        { include: "#generic-parameters" },
        { match: "=", name: "keyword.operator.assignment.luau" },
        { include: "#type" },
      ],
    },
    "type-annotation": {
      begin: r`(:)(?!:)`,
      end: r`(?=[,=;)]|$)|${typeStopWords}`,
      beginCaptures: { 1: { name: "punctuation.separator.type.luau" } },
      name: "meta.type.annotation.luau",
      patterns: [{ include: "#type" }],
    },
    cast: {
      begin: r`(::)`,
      end: r`(?=[,;=)\]}]|$|\s*(?:[+\-*/%^#~]|\.\.|==))|${typeStopWords}`,
      beginCaptures: { 1: { name: "keyword.operator.type.cast.luau" } },
      name: "meta.type.cast.luau",
      patterns: [{ include: "#type" }],
    },

    // ----- types -----
    type: {
      patterns: [
        { include: "#comments" },
        { include: "#strings" },
        {
          begin: r`\b(typeof)\s*(\()`,
          end: r`\)`,
          beginCaptures: { 1: { name: "support.function.builtin.luau" }, 2: { name: "punctuation.section.parens.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.section.parens.end.luau" } },
          patterns: [{ include: "#expressions" }],
        },
        { match: r`\b(?:true|false)\b`, name: "constant.language.boolean.luau" },
        { match: r`\bnil\b`, name: "constant.language.nil.luau" },
        { match: r`\b(?:${primitiveTypes.join("|")})\b`, name: "support.type.primitive.luau" },
        { match: r`\.\.\.`, name: "keyword.operator.variadic.luau" },
        { match: "->", name: "keyword.operator.type.function.luau" },
        { match: r`[?|&]`, name: "keyword.operator.type.luau" },
        {
          begin: r`\{`,
          end: r`\}`,
          name: "meta.type.table.luau",
          beginCaptures: { 0: { name: "punctuation.definition.table.begin.luau" } },
          endCaptures: { 0: { name: "punctuation.definition.table.end.luau" } },
          patterns: [
            { include: "#comments" },
            { match: r`\b(read|write)\b(?=\s+${ident}\s*:)`, name: "storage.modifier.access.luau" },
            {
              match: r`\b(${ident})\s*(:)(?!:)`,
              captures: { 1: { name: "variable.other.property.luau" }, 2: { name: "punctuation.separator.type.luau" } },
            },
            { begin: r`\[`, end: r`\]`, patterns: [{ include: "#type" }] },
            { match: r`[,;]`, name: "punctuation.separator.luau" },
            { match: ":", name: "punctuation.separator.type.luau" },
            { include: "#type" },
          ],
        },
        {
          begin: r`\(`,
          end: r`\)`,
          name: "meta.type.parens.luau",
          patterns: [
            {
              match: r`\b(${ident})\s*(:)(?!:)`,
              captures: { 1: { name: "variable.parameter.luau" }, 2: { name: "punctuation.separator.type.luau" } },
            },
            { match: ",", name: "punctuation.separator.comma.luau" },
            { include: "#type" },
          ],
        },
        {
          begin: "<",
          end: ">",
          name: "meta.type.arguments.luau",
          patterns: [{ match: ",", name: "punctuation.separator.comma.luau" }, { include: "#type" }],
        },
        {
          match: r`\b(${ident})(\.)`,
          captures: { 1: { name: "entity.name.namespace.luau" }, 2: { name: "punctuation.accessor.luau" } },
        },
        { match: r`\b${ident}\b`, name: "entity.name.type.luau" },
      ],
    },

    // ----- ChainLink flavor -----
    chainlink: {
      patterns: [
        {
          // use "Players" -> game:GetService
          match: r`(?<![.:\w])(use)\s*(\(?)\s*(["'])([A-Z]\w*)(\3)`,
          captures: {
            1: { name: "keyword.control.import.use.chainlink" },
            2: { name: "punctuation.section.parens.begin.luau" },
            3: { name: "string.quoted.luau punctuation.definition.string.begin.luau" },
            4: { name: "string.quoted.luau support.class.service.chainlink" },
            5: { name: "string.quoted.luau punctuation.definition.string.end.luau" },
          },
        },
        {
          // use "razorinput" -> ReplicatedStorage.packages.razorinput
          match: r`(?<![.:\w])(use)\s*(\(?)\s*(["'])([a-z][\w-]*)(\3)`,
          captures: {
            1: { name: "keyword.control.import.use.chainlink" },
            2: { name: "punctuation.section.parens.begin.luau" },
            3: { name: "string.quoted.luau punctuation.definition.string.begin.luau" },
            4: { name: "string.quoted.luau entity.name.namespace.package.chainlink" },
            5: { name: "string.quoted.luau punctuation.definition.string.end.luau" },
          },
        },
        {
          // use "./sibling", use "/shared/x", use "@alias" -> module paths
          match: r`(?<![.:\w])(use)\s*(\(?)\s*(["'])([^"'\n]*)(\3)`,
          captures: {
            1: { name: "keyword.control.import.use.chainlink" },
            2: { name: "punctuation.section.parens.begin.luau" },
            3: { name: "string.quoted.luau punctuation.definition.string.begin.luau" },
            4: { name: "string.quoted.luau string.other.path.module.chainlink" },
            5: { name: "string.quoted.luau punctuation.definition.string.end.luau" },
          },
        },
        {
          // new "Part" -> Instance.new
          match: r`(?<![.:\w])(new)\s*(\(?)\s*(["'])(${ident})(\3)`,
          captures: {
            1: { name: "keyword.operator.new.chainlink" },
            2: { name: "punctuation.section.parens.begin.luau" },
            3: { name: "string.quoted.luau punctuation.definition.string.begin.luau" },
            4: { name: "string.quoted.luau support.class.instance.chainlink" },
            5: { name: "string.quoted.luau punctuation.definition.string.end.luau" },
          },
        },
        {
          // asset "ui/icon.png" -> rbxassetid://
          match: r`(?<![.:\w])(asset)\s*(\(?)\s*(["'])([^"'\n]*)(\3)`,
          captures: {
            1: { name: "keyword.control.import.asset.chainlink" },
            2: { name: "punctuation.section.parens.begin.luau" },
            3: { name: "string.quoted.luau punctuation.definition.string.begin.luau" },
            4: { name: "string.quoted.luau string.other.path.asset.chainlink" },
            5: { name: "string.quoted.luau punctuation.definition.string.end.luau" },
          },
        },
        {
          // use script.Parent.X / use(x) / new(x)
          match: r`(?<![.:\w])(?:(use)|(new)|(asset))(?=\s*\(|\s+[A-Za-z_])(?!\s+(?:and|or|then|do|in|end)\b)`,
          captures: {
            1: { name: "keyword.control.import.use.chainlink" },
            2: { name: "keyword.operator.new.chainlink" },
            3: { name: "keyword.control.import.asset.chainlink" },
          },
        },
        {
          // mod:init / mod.priority (the module table of Services and Controllers)
          match: r`(?<![.:\w])(mod)\b(?=\s*[.:])`,
          name: "variable.language.mod.chainlink",
        },
        {
          match: r`(?<=\bmod)\s*(:)\s*(${lifecycle})\b`,
          captures: { 1: { name: "punctuation.accessor.method.luau" }, 2: { name: "support.function.lifecycle.chainlink" } },
        },
        {
          match: r`(?<=\bmod)\s*(\.)\s*(priority)\b`,
          captures: { 1: { name: "punctuation.accessor.luau" }, 2: { name: "support.variable.property.chainlink" } },
        },
      ],
    },
  },
};

// `function mod:init()` and the other bootstrapper hooks get a lifecycle scope on the name.
luau.repository["function-lifecycle"] = {
  begin: r`\b(function)\s+(mod)\s*(:)\s*(${lifecycle})\b`,
  end: r`(?<=\))(?!\s*:)|$`,
  beginCaptures: {
    1: { name: "storage.type.function.luau keyword.declaration.function.luau" },
    2: { name: "variable.language.mod.chainlink" },
    3: { name: "punctuation.accessor.luau" },
    4: { name: "entity.name.function.luau support.function.lifecycle.chainlink" },
  },
  name: "meta.function.luau",
  patterns: luau.repository.function.patterns,
};
for (const list of [luau.repository.statements.patterns, luau.repository.expressions.patterns]) {
  list.splice(list.findIndex((p) => p.include === "#function"), 0, { include: "#function-lifecycle" });
}

// ---------- ChainLink macros injected into Lua (and into another extension's Luau grammar) ----------

const injection = {
  $schema: "https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json",
  scopeName: "chainlink.macros.injection",
  injectionSelector: "L:source.lua -comment -string, L:source.luau -comment -string",
  patterns: [{ include: "#chainlink" }],
  repository: { chainlink: luau.repository.chainlink },
};

// ---------- write ----------

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "syntaxes");
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "luau.tmLanguage.json"), JSON.stringify(luau, null, 2) + "\n");
writeFileSync(join(out, "chainlink-macros.injection.tmLanguage.json"), JSON.stringify(injection, null, 2) + "\n");
console.log("wrote syntaxes/luau.tmLanguage.json, syntaxes/chainlink-macros.injection.tmLanguage.json");
