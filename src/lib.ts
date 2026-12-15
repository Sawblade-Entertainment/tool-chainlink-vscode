// Pure helpers with no dependency on the VS Code API, so they can be unit tested with `node --test`.

import { parse as parseToml } from "smol-toml";
import * as path from "path";

// ---------- chainlink check ----------

export interface CheckDiagnostic {
  file: string; // project-relative, forward slashes
  line: number; // 1-based
  column: number; // 1-based
  severity: "error" | "warning" | string;
  code: string;
  message: string;
  source: string; // "luau-lsp" or "selene"
}

export interface CheckResult {
  files: number;
  errors: number;
  warnings: number;
  diagnostics: CheckDiagnostic[];
  skipped?: string[];
}

/** Parses the stdout of `chainlink check --json`. Throws when it is not a check result. */
export function parseCheckOutput(stdout: string): CheckResult {
  const start = stdout.indexOf("{");
  if (start < 0) {
    throw new Error("chainlink check printed no JSON");
  }
  const raw = JSON.parse(stdout.slice(start));
  if (typeof raw !== "object" || raw === null || !("diagnostics" in raw)) {
    throw new Error("chainlink check printed unexpected JSON");
  }
  return {
    files: raw.files ?? 0,
    errors: raw.errors ?? 0,
    warnings: raw.warnings ?? 0,
    diagnostics: Array.isArray(raw.diagnostics) ? raw.diagnostics : [],
    skipped: Array.isArray(raw.skipped) ? raw.skipped : [],
  };
}

/** Groups diagnostics by file. */
export function groupByFile(diags: CheckDiagnostic[]): Map<string, CheckDiagnostic[]> {
  const out = new Map<string, CheckDiagnostic[]>();
  for (const d of diags) {
    const list = out.get(d.file);
    if (list) {
      list.push(d);
    } else {
      out.set(d.file, [d]);
    }
  }
  return out;
}

/** A documentation link for a diagnostic code, when one is known. */
export function diagnosticCodeUrl(d: Pick<CheckDiagnostic, "source" | "code">): string | undefined {
  if (d.source === "selene" && /^[a-z0-9_]+$/.test(d.code)) {
    return `https://kampfkarren.github.io/selene/lints/${d.code}.html`;
  }
  return undefined;
}

// ---------- chainlink status ----------

export interface ServeClient {
  id?: string;
  connected: boolean;
  lastSeen?: string;
  appliedSeq: number;
  behind: number;
  resyncing?: boolean;
  error?: string;
}

export interface ServeStatus {
  sessionId: string;
  seq: number;
  pending: number;
  reloading: boolean;
  clients: ServeClient[];
  inSync: boolean;
  warnings: { time: string; message: string }[];
}

/** Parses `chainlink status --json`; returns undefined when serve is not reachable. */
export function parseStatusOutput(stdout: string): ServeStatus | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) {
    return undefined;
  }
  try {
    const raw = JSON.parse(stdout.slice(start));
    if (typeof raw !== "object" || raw === null || typeof raw.sessionId !== "string") {
      return undefined;
    }
    return {
      sessionId: raw.sessionId,
      seq: raw.seq ?? 0,
      pending: raw.pending ?? 0,
      reloading: !!raw.reloading,
      clients: Array.isArray(raw.clients) ? raw.clients : [],
      inSync: !!raw.inSync,
      warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
    };
  } catch {
    return undefined;
  }
}

export type SyncState = "synced" | "syncing" | "waiting" | "error";

/** Summarises a serve status into one state for the status bar. */
export function syncState(st: ServeStatus): { state: SyncState; detail: string } {
  const connected = st.clients.filter((c) => c.connected);
  const failing = connected.find((c) => c.error);
  if (failing) {
    return { state: "error", detail: failing.error! };
  }
  if (connected.length === 0) {
    return { state: "waiting", detail: "No Studio plugin connected. Press Connect in the ChainLink plugin." };
  }
  if (st.inSync) {
    return {
      state: "synced",
      detail: connected.length === 1 ? "Studio is in sync" : `${connected.length} Studio sessions in sync`,
    };
  }
  const behind = Math.max(0, ...connected.map((c) => c.behind));
  if (connected.some((c) => c.resyncing)) {
    return { state: "syncing", detail: "Studio is fetching a full snapshot" };
  }
  if (st.reloading) {
    return { state: "syncing", detail: "Reloading chain.toml / packages" };
  }
  return { state: "syncing", detail: behind > 0 ? `Studio is ${behind} change(s) behind` : "Applying changes" };
}

// ---------- chain.toml ----------

export interface Dependency {
  kind: "tool" | "package";
  alias: string; // key in chain.toml
  spec: string; // owner/repo@tag or scope/name@version
  repo: string; // owner/repo or scope/name
  version: string; // tag or version
}

export interface ChainToml {
  packageName?: string;
  packageVersion?: string;
  tools: Dependency[];
  packages: Dependency[];
  roblox: { placeId?: number; userId?: number; groupId?: number };
}

export function splitSpec(spec: string): { repo: string; version: string } | undefined {
  const at = spec.lastIndexOf("@");
  if (at <= 0 || at === spec.length - 1) {
    return undefined;
  }
  const repo = spec.slice(0, at);
  if (!/^[^/@\s]+\/[^/@\s]+$/.test(repo)) {
    return undefined;
  }
  return { repo, version: spec.slice(at + 1) };
}

/** Parses chain.toml text. Throws on invalid TOML. */
export function parseChainToml(text: string): ChainToml {
  const raw = parseToml(text) as Record<string, any>;
  const deps = (section: string, kind: Dependency["kind"]): Dependency[] => {
    const table = raw[section];
    if (typeof table !== "object" || table === null) {
      return [];
    }
    const out: Dependency[] = [];
    for (const [alias, value] of Object.entries(table)) {
      if (typeof value !== "string") {
        continue;
      }
      const parts = splitSpec(value);
      out.push({ kind, alias, spec: value, repo: parts?.repo ?? value, version: parts?.version ?? "" });
    }
    return out.sort((a, b) => a.alias.localeCompare(b.alias));
  };
  const pkg = typeof raw.Package === "object" && raw.Package ? raw.Package : {};
  const rbx = typeof raw.Roblox === "object" && raw.Roblox ? raw.Roblox : {};
  const num = (v: unknown) => (typeof v === "number" || typeof v === "bigint" ? Number(v) : undefined);
  return {
    packageName: typeof pkg.Name === "string" ? pkg.Name : undefined,
    packageVersion: typeof pkg.Version === "string" ? pkg.Version : undefined,
    tools: deps("Tools", "tool"),
    packages: deps("Packages", "package"),
    roblox: { placeId: num(rbx.PlaceId), userId: num(rbx.UserId), groupId: num(rbx.GroupId) },
  };
}

/** The key `chainlink add` would use for a spec (the part after the slash). */
export function defaultAlias(spec: string): string | undefined {
  const parts = splitSpec(spec);
  return parts ? parts.repo.split("/")[1] : undefined;
}

/**
 * Replaces the value of `alias` in the [Tools] or [Packages] table of chain.toml text,
 * keeping comments and formatting. Returns undefined when the entry is not found.
 */
export function replaceSpecInToml(text: string, kind: Dependency["kind"], alias: string, newSpec: string): string | undefined {
  const section = kind === "tool" ? "Tools" : "Packages";
  const lines = text.split(/\r?\n/);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let inSection = false;
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(`^(\\s*(?:${escaped}|"${escaped}"|'${escaped}')\\s*=\\s*)(["'])([^"']*)\\2(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(lines[i]);
    if (header) {
      inSection = header[1].trim() === section;
      continue;
    }
    if (!inSection) {
      continue;
    }
    const m = keyRe.exec(lines[i]);
    if (m) {
      lines[i] = `${m[1]}${m[2]}${newSpec}${m[2]}${m[4]}`;
      return lines.join(eol);
    }
  }
  return undefined;
}

// ---------- versions ----------

interface ParsedVersion {
  nums: number[];
  pre: string;
}

function parseVersion(v: string): ParsedVersion | undefined {
  const m = /^v?(\d+(?:\.\d+)*)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
  if (!m) {
    return undefined;
  }
  return { nums: m[1].split(".").map(Number), pre: m[2] ?? "" };
}

export function isPrerelease(v: string): boolean {
  return !!parseVersion(v)?.pre;
}

/** Compares two version strings (semver-ish, optional leading v). Unparseable versions sort first. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) {
    return pa ? 1 : pb ? -1 : a.localeCompare(b);
  }
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) {
      return d;
    }
  }
  if (pa.pre === pb.pre) {
    return 0;
  }
  if (!pa.pre) {
    return 1;
  }
  if (!pb.pre) {
    return -1;
  }
  return pa.pre.localeCompare(pb.pre, undefined, { numeric: true });
}

/** The newest version, skipping prereleases unless `current` is one. */
export function latestVersion(versions: string[], current?: string): string | undefined {
  const allowPre = current ? isPrerelease(current) : false;
  const candidates = versions.filter((v) => allowPre || !isPrerelease(v));
  return candidates.sort(compareVersions).at(-1);
}

/** Whether `latest` is newer than `current`; keeps the `v` prefix style of the current tag. */
export function isNewer(current: string, latest: string): boolean {
  return !!parseVersion(current) && !!parseVersion(latest) && compareVersions(latest, current) > 0;
}

// ---------- assets ----------

export type AssetType = "Image" | "Audio" | "Model" | "Video" | "Animation";

const assetExtensions: Record<string, AssetType> = {
  ".png": "Image",
  ".jpg": "Image",
  ".jpeg": "Image",
  ".bmp": "Image",
  ".tga": "Image",
  ".mp3": "Audio",
  ".ogg": "Audio",
  ".wav": "Audio",
  ".flac": "Audio",
  ".fbx": "Model",
  ".gltf": "Model",
  ".glb": "Model",
  ".rbxm": "Model",
  ".rbxmx": "Model",
  ".mp4": "Video",
  ".mov": "Video",
};

/** The asset type `chainlink assets` uploads a path (relative to assets/) as, or undefined when skipped. */
export function assetTypeOf(rel: string): AssetType | undefined {
  const name = rel.split("/").at(-1) ?? "";
  if (name.startsWith(".")) {
    return undefined;
  }
  const dot = name.lastIndexOf(".");
  if (dot < 0) {
    return undefined;
  }
  const ext = name.slice(dot).toLowerCase();
  const type = assetExtensions[ext];
  if (type === "Model" && (ext === ".rbxm" || ext === ".rbxmx") && rel.startsWith("animations/")) {
    return "Animation";
  }
  return type;
}

export interface LockedAsset {
  id: string;
  hash: string;
  type?: string;
}

export function parseAssetLock(text: string): Record<string, LockedAsset> {
  const raw = JSON.parse(text);
  return typeof raw === "object" && raw !== null ? raw : {};
}

export type AssetState = "uploaded" | "changed" | "new" | "unsupported";

export function assetState(rel: string, hash: string, lock: Record<string, LockedAsset>): AssetState {
  const type = assetTypeOf(rel);
  if (!type) {
    return "unsupported";
  }
  const entry = lock[rel];
  if (!entry) {
    return "new";
  }
  // Entries from before types were recorded were uploaded as their extension's type.
  const uploadedAs = entry.type ?? (type === "Animation" ? "Model" : type);
  return entry.hash === hash && uploadedAs === type ? "uploaded" : "changed";
}

// ---------- chainlink assets --dry-run ----------

export interface AssetPlan {
  upload: string[]; // "assets/x.png (Image)"
  forget: string[];
  summary?: string;
}

// eslint-disable-next-line no-control-regex
const ansiRe = /\x1b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(s: string): string {
  return s.replace(ansiRe, "");
}

export function parseAssetDryRun(output: string): AssetPlan {
  const plan: AssetPlan = { upload: [], forget: [] };
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    const t = line.trim();
    let m: RegExpExecArray | null;
    if ((m = /^Would upload\s+(.*)$/.exec(t))) {
      plan.upload.push(m[1]);
    } else if ((m = /^Would forget\s+(.*)$/.exec(t))) {
      plan.forget.push(m[1]);
    } else if ((m = /^Finished\s+(.*)$/.exec(t))) {
      plan.summary = m[1];
    }
  }
  return plan;
}

/** Turns `chainlink assets` progress lines into short messages for a progress notification. */
export function assetProgressLine(line: string): string | undefined {
  const m = /^\s*(Uploading|Uploaded|Forgot)\s+(.*)$/.exec(stripAnsi(line));
  return m ? `${m[1]} ${m[2]}` : undefined;
}

// ---------- IntelliSense for ChainLink macros ----------

export type CompletionContext =
  | { kind: "macro"; macro: "use" | "new" | "asset"; content: string; contentStart: number; variable?: string }
  | { kind: "lifecycle"; typed: string; start: number }
  | { kind: "modMember"; typed: string; start: number }
  | { kind: "member"; chain: string; op: "." | ":"; typed: string; start: number }
  | { kind: "code" }
  | { kind: "none" };

/** Index of a `--` comment start outside strings, or -1. */
function commentStart(line: string): number {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") {
        i++;
      } else if (c === quote) {
        quote = undefined;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
    } else if (c === "-" && line[i + 1] === "-") {
      return i;
    }
  }
  return -1;
}

/** Whether the end of the line prefix is inside an unclosed string. */
function inString(prefix: string): boolean {
  let quote: string | undefined;
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix[i];
    if (quote) {
      if (c === "\\") {
        i++;
      } else if (c === quote) {
        quote = undefined;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
    } else if (c === "-" && prefix[i + 1] === "-") {
      return false;
    }
  }
  return !!quote;
}

/** Works out what to complete from the text of the line before the cursor. */
export function completionContext(prefix: string): CompletionContext {
  const macro = /(?:^|[^.:\w])(use|new|asset)\s*\(?\s*(["'])([^"'\\\n]*)$/.exec(prefix);
  if (macro) {
    const contentStart = prefix.length - macro[3].length;
    // The macro word itself must be code, not part of a comment or another string.
    const before = prefix.slice(0, macro.index + macro[0].indexOf(macro[1]));
    if (commentStart(before) >= 0 || inString(before)) {
      return { kind: "none" };
    }
    const variable = /\blocal\s+([A-Za-z_]\w*)\s*(?::[^=]*)?=\s*(?:use|new)\s*\(?\s*["'][^"']*$/.exec(prefix)?.[1];
    return { kind: "macro", macro: macro[1] as "use" | "new" | "asset", content: macro[3], contentStart, variable };
  }
  if (commentStart(prefix) >= 0 || inString(prefix)) {
    return { kind: "none" };
  }
  const hook = /^\s*function\s+mod\s*:\s*(\w*)$/.exec(prefix);
  if (hook) {
    return { kind: "lifecycle", typed: hook[1], start: prefix.length - hook[1].length };
  }
  const member = /(?:^|[^.:\w])mod\.(\w*)$/.exec(prefix);
  if (member) {
    return { kind: "modMember", typed: member[1], start: prefix.length - member[1].length };
  }
  const access = memberAccess(prefix);
  if (access) {
    return { kind: "member", ...access };
  }
  if (/[.:]\s*\w*$/.test(prefix)) {
    return { kind: "none" };
  }
  return { kind: "code" };
}

// ---------- members of what `use` and `new` return ----------

/** `a.b:c("x").` at the end of a line prefix: the chain before the last `.` or `:`, and the word typed after it. */
function memberAccess(prefix: string): { chain: string; op: "." | ":"; typed: string; start: number } | undefined {
  const tail = /([.:])\s*(\w*)$/.exec(prefix);
  if (!tail || /^\s*(?:local\s+)?function\s+[\w.:]*$/.test(prefix)) {
    return undefined;
  }
  // Walk back over names, dots, colons and called parentheses.
  let i = tail.index;
  while (i > 0) {
    const c = prefix[i - 1];
    if (/[\w.:]/.test(c)) {
      i--;
    } else if (c === " " || c === "\t") {
      // Spaces only around a dot or colon: `a . b`, not `return b`.
      let k = i - 1;
      while (k > 0 && /\s/.test(prefix[k - 1])) {
        k--;
      }
      if (!/[.:]/.test(prefix[i] ?? "") && !/[.:]/.test(prefix[k - 1] ?? "")) {
        break;
      }
      i = k;
    } else if (c === ")") {
      let depth = 0;
      let j = i - 1;
      for (; j >= 0; j--) {
        const d = prefix[j];
        if (d === '"' || d === "'" || d === "`") {
          j = prefix.lastIndexOf(d, j - 1);
          if (j < 0) {
            return undefined;
          }
        } else if (d === ")") {
          depth++;
        } else if (d === "(" && --depth === 0) {
          break;
        }
      }
      if (j < 0) {
        return undefined;
      }
      i = j;
    } else {
      break;
    }
  }
  const chain = prefix.slice(i, tail.index).trim();
  const first = /^[A-Za-z_]\w*/.exec(chain)?.[0];
  if (!first || /^(local|return|and|or|not|then|do|else|elseif|end|if|while|until|in|for|function)$/.test(first)) {
    return undefined;
  }
  return { chain, op: tail[1] as "." | ":", typed: tail[2], start: prefix.length - tail[2].length };
}

/** How a local got its value, as far as completions care. */
export type LocalDecl =
  | { macro: "use" | "new"; spec: string } // local X = use "…" / new "…"
  | { type: string } // local x: Player, or a parameter (player: Player)
  | { expr: string }; // local x = Players.LocalPlayer

/** What a local was assigned from: `local X = use "…"` or `local X = new "…"`. */
export interface MacroBinding {
  macro: "use" | "new";
  spec: string;
}

/** The `use`/`new` locals of a file; a later assignment to the same name wins. */
export function macroBindings(source: string): Map<string, MacroBinding> {
  const out = new Map<string, MacroBinding>();
  for (const [name, decl] of localDeclarations(source)) {
    if ("macro" in decl) {
      out.set(name, decl);
    }
  }
  return out;
}

/**
 * The locals and parameters of a file and where their values come from; a later declaration of
 * the same name wins. Only the forms completions can follow: macros, type annotations and
 * `local x = a.b:c("…")` chains.
 */
export function localDeclarations(source: string): Map<string, LocalDecl> {
  const code = blankComments(source);
  const found: { at: number; name: string; decl: LocalDecl }[] = [];
  for (const m of code.matchAll(/\blocal\s+([A-Za-z_]\w*)\s*(?::\s*([^=\n]+?))?\s*=\s*(use|new)\s*\(?\s*(["'])([^"'\n]+)\4/g)) {
    found.push({ at: m.index!, name: m[1], decl: { macro: m[3] as "use" | "new", spec: m[5] } });
  }
  for (const m of code.matchAll(/\blocal\s+([A-Za-z_]\w*)\s*=\s*([A-Za-z_][\w.:]*(?:\([^()\n]*\)[\w.:]*)*)[ \t]*;?[ \t]*(?=\n|$)/g)) {
    if (!/^(use|new|asset)$/.test(m[2])) {
      found.push({ at: m.index!, name: m[1], decl: { expr: m[2] } });
    }
  }
  // Annotated locals and parameters: `local x: T`, `(a: T, b: U)`.
  for (const m of code.matchAll(/(?:\blocal\s+|[(,]\s*)([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w.]*)(?![\w.]|\s*\()/g)) {
    const prev = [...found].reverse().find((f) => f.name === m[1]);
    if (prev && prev.at === m.index! && "macro" in prev.decl) {
      continue; // local X: T = use "…": the macro says more
    }
    found.push({ at: m.index! + 0.5, name: m[1], decl: { type: m[2] } });
  }
  found.sort((a, b) => a.at - b.at);
  const out = new Map<string, LocalDecl>();
  for (const f of found) {
    out.delete(f.name); // keep insertion order = declaration order
    out.set(f.name, f.decl);
  }
  return out;
}

/** Names a file defines with `local function f` or `function f`, for plain completions. */
export function definedFunctions(source: string): string[] {
  const code = blankComments(source);
  return [...new Set([...code.matchAll(/^\s*(?:local\s+)?function\s+([A-Za-z_]\w*)\s*\(/gm)].map((m) => m[1]))];
}

// ---------- the Roblox and Luau type definitions ----------

export interface RobloxMember {
  name: string;
  kind: "property" | "event" | "method" | "function";
  type: string; // a property's type, or the parameters of a function (without self)
  returns?: string;
  deprecated?: boolean;
  overloads?: number; // other signatures besides this one
}

export interface RobloxType {
  name: string;
  /** class: `declare extern type`; table: a `type X = { … }` alias or a global's table. */
  kind: "class" | "table";
  superclass?: string;
  generics?: string[];
  members: RobloxMember[];
}

export interface RobloxTypes {
  types: Map<string, RobloxType>;
  globals: Map<string, RobloxMember>;
}

/** A named type with its generic arguments: `RBXScriptSignal<Player>`. */
export interface TypeRef {
  name: string;
  args?: string;
}

/** Splits at `sep` outside brackets, parentheses, braces and generics. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(" || c === "{" || c === "[" || c === "<") {
      depth++;
    } else if (c === ")" || c === "}" || c === "]" || (c === ">" && text[i - 1] !== "-")) {
      depth--;
    } else if (depth === 0 && text.startsWith(sep, i)) {
      out.push(text.slice(start, i));
      start = i + sep.length;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** The index of the bracket closing the one at `open`. */
function matching(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const close = pairs[text[open]];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) {
      depth++;
    } else if (text[i] === close && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function stripParens(t: string): string {
  t = t.trim();
  while (t.startsWith("(") && matching(t, 0) === t.length - 1) {
    t = t.slice(1, -1).trim();
  }
  return t;
}

/** The parameters and return type of a function type, or undefined for any other type. */
function functionType(type: string): { params: string; returns: string; overloads: number } | undefined {
  const parts = splitTop(type.trim(), "&");
  let s = stripParens(parts[0]).replace(/^<[^>]*>\s*/, "");
  if (!s.startsWith("(")) {
    return undefined;
  }
  const close = matching(s, 0);
  const after = s.slice(close + 1).trim();
  if (close < 0 || !after.startsWith("->")) {
    return undefined;
  }
  return { params: s.slice(1, close).trim(), returns: after.slice(2).trim(), overloads: parts.length - 1 };
}

/** Members of the `{ name: type, … }` tables in a type expression (several when joined with `&`). */
function tableMembers(text: string): RobloxMember[] {
  const out: RobloxMember[] = [];
  for (const part of splitTop(text, "&")) {
    const t = part.trim();
    if (!t.startsWith("{")) {
      continue;
    }
    for (const field of splitTop(t.slice(1, matching(t, 0)), ",")) {
      const m = /^\s*([A-Za-z_]\w*)\s*:\s*([\s\S]+?)\s*$/.exec(field);
      if (!m) {
        continue;
      }
      const fn = functionType(m[2]);
      if (!fn) {
        out.push({ name: m[1], kind: /^RBXScriptSignal\b/.test(m[2]) ? "event" : "property", type: m[2].replace(/\s+/g, " ") });
        continue;
      }
      const params = splitTop(fn.params, ",").map((p) => p.trim()).filter(Boolean);
      const isMethod = /^self\b/.test(params[0] ?? "");
      out.push({
        name: m[1],
        kind: isMethod ? "method" : "function",
        type: (isMethod ? params.slice(1) : params).join(", "),
        returns: fn.returns,
        overloads: fn.overloads || undefined,
      });
    }
  }
  return out;
}

/** The text of a type expression starting at `lines[i].slice(col)`, through its closing bracket and any `& {…}`. */
function collectType(lines: string[], i: number, col: number): { text: string; end: number } {
  let text = lines[i].slice(col);
  let end = i;
  const open = (s: string) => {
    let d = 0;
    for (const c of s) {
      d += c === "{" || c === "(" ? 1 : c === "}" || c === ")" ? -1 : 0;
    }
    return d;
  };
  while (end + 1 < lines.length && (open(text) > 0 || /&\s*$/.test(text) || /^\s*&/.test(lines[end + 1]))) {
    end++;
    text += "\n" + lines[end];
  }
  return { text, end };
}

/**
 * Reads luau-lsp's Roblox definitions (globalTypes.d.luau) and Luau's own libraries: classes and
 * enums (`declare extern type`), table types (`type X = { … }`, such as RBXScriptSignal and the
 * Enum list) and globals (`declare game: DataModel`, `declare Vector3: { … }`, `declare function`).
 */
export function parseRobloxTypes(text: string): RobloxTypes {
  const types = new Map<string, RobloxType>();
  const globals = new Map<string, RobloxMember>();
  const lines = `${text}\n${luauLibraries}`.split("\n");
  let deprecated = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^@/.test(line)) {
      deprecated = deprecated || /deprecated/.test(line);
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^declare extern type (\w+)(?: extends (\w+))? with(\s+end)?\s*$/.exec(line))) {
      const type: RobloxType = { name: m[1], kind: "class", superclass: m[2], members: [] };
      types.set(m[1], type);
      if (!m[3]) {
        i = classBody(lines, i + 1, type);
      }
    } else if ((m = /^(?:export\s+)?type (\w+)(?:<(.*?)>)?\s*=\s*/.exec(line))) {
      const { text: body, end } = collectType(lines, i, m[0].length);
      if (body.trim().startsWith("{")) {
        const generics = m[2] ? splitTop(m[2], ",").map((g) => g.split("=")[0].trim()) : undefined;
        types.set(m[1], { name: m[1], kind: "table", generics, members: tableMembers(body) });
      }
      i = end;
    } else if ((m = /^declare (\w+)\s*:\s*/.exec(line))) {
      const { text: body, end } = collectType(lines, i, m[0].length);
      if (body.trim().startsWith("{")) {
        types.set(`global ${m[1]}`, { name: `global ${m[1]}`, kind: "table", members: tableMembers(body) });
        globals.set(m[1], { name: m[1], kind: "property", type: `global ${m[1]}`, deprecated: deprecated || undefined });
      } else {
        globals.set(m[1], { name: m[1], kind: "property", type: body.trim(), deprecated: deprecated || undefined });
      }
      i = end;
    } else if ((m = /^declare function (\w+)(?:<[^>]*>)?\((.*)\)(?:\s*:\s*(.+?))?\s*$/.exec(line))) {
      if (!globals.has(m[1])) {
        globals.set(m[1], { name: m[1], kind: "function", type: m[2], returns: m[3], deprecated: deprecated || undefined });
      }
    }
    deprecated = false;
  }
  return { types, globals };
}

/** Reads a class's members up to its `end`; returns the index of that line. */
function classBody(lines: string[], start: number, type: RobloxType): number {
  let deprecated = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (/^end\s*$/.test(line)) {
      return i;
    }
    if (/^\s+@/.test(line)) {
      deprecated = deprecated || /deprecated/.test(line);
      continue;
    }
    const head = /^\s+function (\w+)\(/.exec(line);
    let fn: string[] | undefined;
    if (head) {
      const close = matching(line, head[0].length - 1);
      const params = splitTop(line.slice(head[0].length, close), ",").map((p) => p.trim());
      const returns = /^\s*:\s*(.+?)\s*$/.exec(line.slice(close + 1))?.[1];
      fn = [line, head[1], (params[0] ?? "").startsWith("self") ? params.slice(1).join(", ") : params.join(", "), returns as string];
    }
    const prop = fn ? undefined : /^\s+(\w+):\s*(.+?)\s*$/.exec(line);
    if (fn) {
      const same = type.members.find((x) => x.name === fn[1] && x.kind === "method");
      if (same) {
        same.overloads = (same.overloads ?? 0) + 1;
      } else {
        type.members.push({ name: fn[1], kind: "method", type: fn[2], returns: fn[3], deprecated: deprecated || undefined });
      }
    } else if (prop) {
      const kind = /^RBXScriptSignal\b/.test(prop[2]) ? "event" : "property";
      type.members.push({ name: prop[1], kind, type: prop[2], deprecated: deprecated || undefined });
    }
    deprecated = false;
  }
  return lines.length;
}

/** The single named type a type expression stands for: `Player?` → Player, `RBXScriptSignal<Player>`. */
export function typeRef(expr: string | undefined): TypeRef | undefined {
  if (!expr) {
    return undefined;
  }
  const parts = splitTop(stripParens(expr), "|")
    .map((p) => stripParens(p).replace(/\?$/, "").trim())
    .filter((p) => p && p !== "nil");
  if (parts.length !== 1) {
    return undefined;
  }
  const m = /^((?:global )?[A-Za-z_]\w*)(?:\s*<([\s\S]*)>)?$/.exec(stripParens(parts[0]));
  return m ? { name: m[1], args: m[2] } : undefined;
}

/** The members of a type and its superclasses (nearest first), each with the type that declares it. */
export function typeMembers(db: RobloxTypes, ref: TypeRef): { member: RobloxMember; owner: string }[] {
  const out: { member: RobloxMember; owner: string }[] = [];
  const seen = new Set<string>();
  for (let t = db.types.get(ref.name); t && !seen.has(t.name); t = t.superclass ? db.types.get(t.superclass) : undefined) {
    seen.add(t.name);
    // Fill in generic arguments, so RBXScriptSignal<Player>'s Connect takes (Player) -> ().
    const subst = (s: string | undefined) => {
      if (!s || !t!.generics?.length) {
        return s;
      }
      const args = ref.args ? splitTop(ref.args, ",").map((a) => a.trim()) : [];
      let r = s;
      t!.generics.forEach((g, i) => {
        const arg = args[i] ?? (g.endsWith("...") ? "...any" : "any");
        const name = g.replace(/\.\.\.$/, "");
        r = g.endsWith("...")
          ? r.replace(new RegExp(`\\(${name}\\.\\.\\.\\)`, "g"), `(${stripParens(arg)})`).replace(new RegExp(`\\b${name}\\.\\.\\.`, "g"), stripParens(arg))
          : r.replace(new RegExp(`\\b${name}\\b`, "g"), arg);
      });
      return r;
    };
    for (const member of t.members) {
      if (!out.some((o) => o.member.name === member.name)) {
        out.push({ member: t.generics ? { ...member, type: subst(member.type)!, returns: subst(member.returns) } : member, owner: t.name });
      }
    }
  }
  return out;
}

/** Methods whose result is the class named by their string argument: `game:GetService("Players")`. */
const classArgMethods = new Set([
  "GetService", "FindService", "new", "FindFirstChildOfClass", "FindFirstChildWhichIsA", "FindFirstAncestorOfClass", "FindFirstAncestorWhichIsA",
]);

export interface ChainStep {
  op: "." | ":";
  name: string;
  args?: string; // set when the step is called
}

export interface Chain {
  root: string;
  rootArgs?: string; // the root is called: `UserSettings()`
  steps: ChainStep[];
}

/** Parses `a.b:c("x").d` into its root and steps; undefined for anything else (indexing, operators). */
export function parseChain(expr: string): Chain | undefined {
  const s = expr.trim();
  const ident = /^[A-Za-z_]\w*/;
  const root = ident.exec(s);
  if (!root) {
    return undefined;
  }
  let i = root[0].length;
  const call = (): string | undefined | null => {
    while (s[i] === " ") {
      i++;
    }
    if (s[i] !== "(") {
      return undefined;
    }
    const close = matchingCode(s, i);
    if (close < 0) {
      return null;
    }
    const args = s.slice(i + 1, close);
    i = close + 1;
    return args;
  };
  const chain: Chain = { root: root[0], steps: [] };
  const rootArgs = call();
  if (rootArgs === null) {
    return undefined;
  }
  chain.rootArgs = rootArgs;
  while (i < s.length) {
    while (s[i] === " ") {
      i++;
    }
    const op = s[i];
    if (op !== "." && op !== ":") {
      return i >= s.length ? chain : undefined;
    }
    i++;
    while (s[i] === " ") {
      i++;
    }
    const name = ident.exec(s.slice(i));
    if (!name) {
      return undefined;
    }
    i += name[0].length;
    const args = call();
    if (args === null || (op === ":" && args === undefined)) {
      return undefined;
    }
    chain.steps.push({ op, name: name[0], args });
  }
  return chain;
}

/** Like matching(), for code: skips brackets inside strings. */
function matchingCode(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'" || c === "`") {
      const end = s.indexOf(c, i + 1);
      if (end < 0) {
        return -1;
      }
      i = end;
    } else if (c === "(") {
      depth++;
    } else if (c === ")" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

/** What calling or indexing a member gives. */
function stepResult(db: RobloxTypes, member: RobloxMember, args: string | undefined): TypeRef | undefined {
  const callable = member.kind === "method" || member.kind === "function";
  if (callable !== (args !== undefined)) {
    return undefined;
  }
  if (!callable) {
    return typeRef(member.type);
  }
  const named = /^\s*["'](\w+)["']/.exec(args ?? "");
  if (named && classArgMethods.has(member.name) && db.types.get(named[1])?.kind === "class") {
    return { name: named[1] };
  }
  // A function returning several values: completions follow the first.
  return typeRef(splitTop(stripParens(member.returns ?? ""), ",")[0]);
}

/** Follows a chain's steps from the type of its root. */
export function resolveSteps(db: RobloxTypes, start: TypeRef | undefined, steps: ChainStep[]): TypeRef | undefined {
  let cur = start;
  for (const step of steps) {
    if (!cur) {
      return undefined;
    }
    const found = typeMembers(db, cur).find((m) => m.member.name === step.name);
    cur = found ? stepResult(db, found.member, step.args) : undefined;
  }
  return cur;
}

/** The type a global gives, called or not. */
export function globalType(db: RobloxTypes, name: string, args: string | undefined): TypeRef | undefined {
  const g = db.globals.get(name);
  return g ? stepResult(db, g, args) : undefined;
}

/** How a type is written in Lua: `Enum.KeyCode` for EnumKeyCode_INTERNAL, `Vector3` for the Vector3 global. */
export function typeDisplayName(db: RobloxTypes, name: string): string {
  if (!/^(?:global )?\w+$/.test(name)) {
    // A whole type expression: rename the enum types inside it.
    return name.replace(/\bEnum(\w+)\b/g, (whole) => typeDisplayName(db, whole));
  }
  const internal = /^Enum(\w+)_INTERNAL$/.exec(name);
  if (internal) {
    return `Enum.${internal[1]}`;
  }
  if (/^Enum\w+$/.test(name) && db.types.has(`${name}_INTERNAL`)) {
    return `Enum.${name.slice(4)}`;
  }
  if (name === "ENUM_LIST") {
    return "Enum";
  }
  return name.replace(/^global /, "");
}

/** The Roblox reference page for a member, when there is one. */
export function memberDocUrl(db: RobloxTypes, owner: string, member: RobloxMember): string | undefined {
  const base = "https://create.roblox.com/docs/reference/engine";
  const internal = /^Enum(\w+)_INTERNAL$/.exec(owner);
  if (internal) {
    return `${base}/enums/${internal[1]}`;
  }
  if (owner === "ENUM_LIST") {
    return `${base}/enums/${member.name}`;
  }
  const global = /^global (\w+)$/.exec(owner);
  if (global) {
    return /^[a-z]/.test(global[1]) ? `${base}/libraries/${global[1]}#${member.name}` : `${base}/datatypes/${global[1]}#${member.name}`;
  }
  let isClass = false;
  for (let t = db.types.get(owner), n = 0; t && n < 50; t = t.superclass ? db.types.get(t.superclass) : undefined, n++) {
    if (t.name === "Instance") {
      isClass = true;
    }
  }
  if (isClass) {
    return `${base}/classes/${owner}#${member.name}`;
  }
  return db.types.has(owner) && !owner.startsWith("Enum") ? `${base}/datatypes/${owner}#${member.name}` : undefined;
}

/** Luau's standard libraries, which globalTypes.d.luau leaves to luau-lsp itself. */
const luauLibraries = `
declare math: {
  pi: number, huge: number,
  abs: (x: number) -> number, acos: (x: number) -> number, asin: (x: number) -> number, atan: (x: number) -> number,
  atan2: (y: number, x: number) -> number, ceil: (x: number) -> number, clamp: (x: number, min: number, max: number) -> number,
  cos: (x: number) -> number, cosh: (x: number) -> number, deg: (x: number) -> number, exp: (x: number) -> number,
  floor: (x: number) -> number, fmod: (x: number, y: number) -> number, frexp: (x: number) -> (number, number),
  ldexp: (s: number, e: number) -> number, lerp: (a: number, b: number, t: number) -> number, log: (x: number, base: number?) -> number,
  log10: (x: number) -> number, map: (x: number, inMin: number, inMax: number, outMin: number, outMax: number) -> number,
  max: (x: number, ...number) -> number, min: (x: number, ...number) -> number, modf: (x: number) -> (number, number),
  noise: (x: number, y: number?, z: number?) -> number, pow: (x: number, y: number) -> number, rad: (x: number) -> number,
  random: (m: number?, n: number?) -> number, randomseed: (seed: number) -> (), round: (x: number) -> number,
  sign: (x: number) -> number, sin: (x: number) -> number, sinh: (x: number) -> number, sqrt: (x: number) -> number,
  tan: (x: number) -> number, tanh: (x: number) -> number, isnan: (x: number) -> boolean, isinf: (x: number) -> boolean,
  isfinite: (x: number) -> boolean,
}
declare string: {
  byte: (s: string, i: number?, j: number?) -> ...number, char: (...number) -> string,
  find: (s: string, pattern: string, init: number?, plain: boolean?) -> (number?, number?, ...string),
  format: (format: string, ...any) -> string, gmatch: (s: string, pattern: string) -> () -> ...string,
  gsub: (s: string, pattern: string, repl: string | { [string]: string } | (...string) -> string, n: number?) -> (string, number),
  len: (s: string) -> number, lower: (s: string) -> string, match: (s: string, pattern: string, init: number?) -> ...string?,
  pack: (format: string, ...any) -> string, packsize: (format: string) -> number, rep: (s: string, n: number, sep: string?) -> string,
  reverse: (s: string) -> string, split: (s: string, separator: string?) -> { string }, sub: (s: string, i: number, j: number?) -> string,
  unpack: (format: string, s: string, pos: number?) -> ...any, upper: (s: string) -> string,
}
declare table: {
  clear: (t: { any }) -> (), clone: (t: { any }) -> { any }, concat: (t: { any }, sep: string?, i: number?, j: number?) -> string,
  create: (count: number, value: any?) -> { any }, find: (t: { any }, value: any, init: number?) -> number?,
  freeze: (t: { any }) -> { any }, insert: ((t: { any }, value: any) -> ()) & ((t: { any }, pos: number, value: any) -> ()),
  isfrozen: (t: { any }) -> boolean, maxn: (t: { any }) -> number, move: (src: { any }, a: number, b: number, t: number, dst: { any }?) -> { any },
  pack: (...any) -> { n: number, [number]: any }, remove: (t: { any }, pos: number?) -> any?,
  sort: (t: { any }, comp: ((a: any, b: any) -> boolean)?) -> (), unpack: (t: { any }, i: number?, j: number?) -> ...any,
}
declare os: {
  clock: () -> number, date: (format: string?, time: number?) -> string | { [string]: any },
  difftime: (t2: number, t1: number?) -> number, time: (t: { [string]: any }?) -> number,
}
declare coroutine: {
  close: (co: thread) -> (boolean, any?), create: (f: (...any) -> ...any) -> thread, isyieldable: () -> boolean,
  resume: (co: thread, ...any) -> (boolean, ...any), running: () -> thread, status: (co: thread) -> string,
  wrap: (f: (...any) -> ...any) -> (...any) -> ...any, yield: (...any) -> ...any,
}
declare bit32: {
  arshift: (n: number, i: number) -> number, band: (...number) -> number, bnot: (n: number) -> number, bor: (...number) -> number,
  btest: (...number) -> boolean, bxor: (...number) -> number, byteswap: (n: number) -> number, countlz: (n: number) -> number,
  countrz: (n: number) -> number, extract: (n: number, field: number, width: number?) -> number, lrotate: (n: number, i: number) -> number,
  lshift: (n: number, i: number) -> number, replace: (n: number, v: number, field: number, width: number?) -> number,
  rrotate: (n: number, i: number) -> number, rshift: (n: number, i: number) -> number,
}
declare buffer: {
  create: (size: number) -> buffer, fromstring: (str: string) -> buffer, tostring: (b: buffer) -> string, len: (b: buffer) -> number,
  copy: (target: buffer, targetOffset: number, source: buffer, sourceOffset: number?, count: number?) -> (),
  fill: (b: buffer, offset: number, value: number, count: number?) -> (),
  readi8: (b: buffer, offset: number) -> number, readu8: (b: buffer, offset: number) -> number,
  readi16: (b: buffer, offset: number) -> number, readu16: (b: buffer, offset: number) -> number,
  readi32: (b: buffer, offset: number) -> number, readu32: (b: buffer, offset: number) -> number,
  readf32: (b: buffer, offset: number) -> number, readf64: (b: buffer, offset: number) -> number,
  writei8: (b: buffer, offset: number, value: number) -> (), writeu8: (b: buffer, offset: number, value: number) -> (),
  writei16: (b: buffer, offset: number, value: number) -> (), writeu16: (b: buffer, offset: number, value: number) -> (),
  writei32: (b: buffer, offset: number, value: number) -> (), writeu32: (b: buffer, offset: number, value: number) -> (),
  writef32: (b: buffer, offset: number, value: number) -> (), writef64: (b: buffer, offset: number, value: number) -> (),
  readstring: (b: buffer, offset: number, count: number) -> string, writestring: (b: buffer, offset: number, value: string, count: number?) -> (),
  readbits: (b: buffer, bitOffset: number, bitCount: number) -> number, writebits: (b: buffer, bitOffset: number, bitCount: number, value: number) -> (),
}
declare vector: {
  zero: vector, one: vector,
  create: (x: number, y: number, z: number) -> vector, magnitude: (v: vector) -> number, normalize: (v: vector) -> vector,
  cross: (a: vector, b: vector) -> vector, dot: (a: vector, b: vector) -> number, angle: (a: vector, b: vector, axis: vector?) -> number,
  floor: (v: vector) -> vector, ceil: (v: vector) -> vector, abs: (v: vector) -> vector, sign: (v: vector) -> vector,
  clamp: (v: vector, min: vector, max: vector) -> vector, max: (...vector) -> vector, min: (...vector) -> vector,
}
declare function print(...: any)
declare function error(message: any, level: number?)
declare function assert<T>(value: T, message: string?): T
declare function type(value: any): string
declare function typeof(value: any): string
declare function tostring(value: any): string
declare function tonumber(value: any, base: number?): number?
declare function pairs(t: { [any]: any })
declare function ipairs(t: { any })
declare function next(t: { [any]: any }, index: any?)
declare function select(index: number | "#", ...: any): any
declare function pcall(f: (...any) -> ...any, ...: any): (boolean, ...any)
declare function xpcall(f: (...any) -> ...any, handler: (err: any) -> any, ...: any): (boolean, ...any)
declare function setmetatable<T>(t: T, mt: { [any]: any }?): T
declare function getmetatable(t: any): { [any]: any }?
declare function rawget(t: { [any]: any }, key: any): any
declare function rawset(t: { [any]: any }, key: any, value: any)
declare function rawequal(a: any, b: any): boolean
declare function rawlen(t: { [any]: any } | string): number
declare function unpack(t: { any }, i: number?, j: number?): ...any
declare function require(module: ModuleScript | string): any
declare function newproxy(addMetatable: boolean?): any
declare function gcinfo(): number
`;

export interface ModuleMember {
  name: string;
  kind: "function" | "method" | "field";
  params?: string; // for functions and methods, as written
  value?: string; // for fields, the start of what is assigned
  doc?: string; // `--` comment lines right above
}

export interface ModuleExports {
  members: ModuleMember[];
  /** The module returns what it requires from here (`local x = require(…)` … `return x`). */
  reexport?: string;
}

/** Replaces comments with spaces, keeping offsets and line breaks. */
function blankComments(source: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  let out = "";
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== "\n") {
        j += source[j] === "\\" ? 2 : 1;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "[" && /^\[=*\[/.test(source.slice(i, i + 64))) {
      const eq = /^\[(=*)\[/.exec(source.slice(i))![1];
      const close = source.indexOf(`]${eq}]`, i);
      const end = close < 0 ? source.length : close + eq.length + 2;
      out += source.slice(i, end);
      i = end;
    } else if (c === "-" && source[i + 1] === "-") {
      const long = /^--\[(=*)\[/.exec(source.slice(i, i + 64));
      let end: number;
      if (long) {
        const close = source.indexOf(`]${long[1]}]`, i);
        end = close < 0 ? source.length : close + long[1].length + 2;
      } else {
        const nl = source.indexOf("\n", i);
        end = nl < 0 ? source.length : nl;
      }
      out += blank(source.slice(i, end));
      i = end;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Also blanks string contents, so brackets inside strings don't count. */
function blankStrings(code: string): string {
  return code
    .replace(/\[(=*)\[[\s\S]*?\]\1\]/g, (s) => s.replace(/[^\n]/g, " "))
    .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, (s) => s[0] + " ".repeat(s.length - 2) + s[0]);
}

/** The `--` comment lines right above line `lineIndex`, without the dashes. */
function docAbove(lines: string[], lineIndex: number): string | undefined {
  const doc: string[] = [];
  for (let i = lineIndex - 1; i >= 0; i--) {
    const m = /^\s*---?\s?(.*)$/.exec(lines[i]);
    if (!m || /^\s*--\[/.test(lines[i])) {
      break;
    }
    doc.unshift(m[1]);
  }
  const text = doc.join("\n").trim();
  return text || undefined;
}

/** The fields of the table constructor whose `{` is at `open`, at its top level. */
function tableFields(code: string, flat: string, open: number, lines: string[]): ModuleMember[] {
  const out: ModuleMember[] = [];
  let depth = 0;
  for (let i = open; i < flat.length; i++) {
    const c = flat[i];
    if (c === "{" || c === "(" || c === "[") {
      depth++;
    } else if (c === "}" || c === ")" || c === "]") {
      if (--depth === 0) {
        break;
      }
    } else if (depth === 1 && /[A-Za-z_]/.test(c) && /[\s{,;]/.test(flat[i - 1])) {
      const m = /^([A-Za-z_]\w*)\s*=(?!=)\s*/.exec(flat.slice(i, i + 200));
      if (m) {
        const valueAt = i + m[0].length;
        const fn = /^function\s*(\([^)]*\))/.exec(code.slice(valueAt, valueAt + 400));
        const line = code.slice(0, i).split("\n").length - 1;
        out.push(
          fn
            ? { name: m[1], kind: "function", params: fn[1].slice(1, -1).trim(), doc: docAbove(lines, line) }
            : { name: m[1], kind: "field", value: /^[^,;\n]*/.exec(code.slice(valueAt, valueAt + 80))![0].trim(), doc: docAbove(lines, line) },
        );
        i = valueAt - 1;
      }
    }
  }
  return out;
}

/**
 * What a Luau module gives to `use`: the table it returns, with the functions, methods and fields
 * it defines on it. `wrapped` is for ChainLink Services and Controllers, which return `mod`.
 */
export function moduleExports(source: string, wrapped = false): ModuleExports {
  const code = blankComments(source);
  const flat = blankStrings(code);
  const lines = source.split("\n");
  const returns = [...flat.matchAll(/^return\s+(.+?)\s*;?\s*$/gm)];
  const last = returns.at(-1);
  let name: string | undefined = wrapped && !last ? "mod" : undefined;
  const members: ModuleMember[] = [];
  if (last) {
    const ident = /^([A-Za-z_]\w*)$/.exec(last[1]);
    if (ident) {
      name = ident[1];
    } else if (last[1].startsWith("{")) {
      return { members: tableFields(code, flat, last.index! + last[0].indexOf("{"), lines) };
    } else {
      const req = /^require\s*\(?\s*(.+?)\s*\)?$/.exec(code.slice(last.index! + 7, last.index! + last[0].length).trim());
      return { members: [], reexport: req ? req[1].replace(/^\(|\)$/g, "").trim() : undefined };
    }
  }
  if (!name) {
    return { members };
  }
  const id = name.replace(/\$/g, "\\$");
  const add = (m: ModuleMember) => {
    if (!members.some((x) => x.name === m.name)) {
      members.push(m);
    }
  };
  const lineOf = (index: number) => flat.slice(0, index).split("\n").length - 1;

  const decl = new RegExp(`^\\s*local\\s+${id}\\s*(?::[^=\\n]*)?=\\s*`, "m").exec(flat);
  if (decl) {
    const at = decl.index + decl[0].length;
    const rest = code.slice(at, at + 400);
    const req = /^require\s*\(?\s*([^\n)]+?)\s*\)?\s*(?:$|\n|;)/.exec(rest);
    if (req) {
      return { members, reexport: req[1].trim() };
    }
    const open = /^(?:setmetatable\s*\(\s*)?\{/.exec(flat.slice(at, at + 64));
    if (open) {
      tableFields(code, flat, at + open[0].length - 1, lines).forEach(add);
    }
  }
  for (const m of flat.matchAll(new RegExp(`^\\s*function\\s+${id}\\s*([.:])\\s*([A-Za-z_]\\w*)\\s*(?:<[^>]*>)?\\s*\\(`, "gm"))) {
    const open = m.index! + m[0].length;
    let depth = 1;
    let close = open;
    while (close < flat.length && depth > 0) {
      depth += flat[close] === "(" ? 1 : flat[close] === ")" ? -1 : 0;
      close++;
    }
    const params = code.slice(open, close - 1).replace(/\s+/g, " ").trim();
    add({ name: m[2], kind: m[1] === ":" ? "method" : "function", params, doc: docAbove(lines, lineOf(m.index! + m[0].search(/\S/))) });
  }
  for (const m of flat.matchAll(new RegExp(`^\\s*${id}\\s*\\.\\s*([A-Za-z_]\\w*)\\s*(?::[^=\\n]*)?=(?!=)\\s*`, "gm"))) {
    const at = m.index! + m[0].length;
    const fn = /^function\s*(?:<[^>]*>)?\s*\(([^)]*)\)/.exec(code.slice(at, at + 400));
    const line = lineOf(m.index! + m[0].search(/\S/));
    add(
      fn
        ? { name: m[1], kind: "function", params: fn[1].replace(/\s+/g, " ").trim(), doc: docAbove(lines, line) }
        : { name: m[1], kind: "field", value: /^[^\n;]*/.exec(code.slice(at, at + 80))![0].trim(), doc: docAbove(lines, line) },
    );
  }
  return { members };
}

/**
 * The file a `require(…)` argument inside `fromFile` names, for following a module that returns
 * another one: `script.X`, `script.Parent.X`, `"./x"`, `"../x"` and `"@self/x"`.
 */
export function resolveRequire(arg: string, fromFile: string, isFile: (p: string) => boolean): string | undefined {
  const isInit = /^init\.luau?$/.test(path.basename(fromFile));
  const dir = path.dirname(fromFile);
  let base: string | undefined;
  const str = /^(["'`])(.+)\1$/.exec(arg);
  if (str) {
    const spec = str[2];
    if (spec.startsWith("@self/")) {
      base = isInit ? path.join(dir, spec.slice(6)) : undefined;
    } else if (spec.startsWith("./") || spec.startsWith("../")) {
      base = path.resolve(isInit ? path.dirname(dir) : dir, spec);
    }
  } else {
    const parts = arg.replace(/\s+/g, "").split(".");
    if (parts[0] !== "script") {
      return undefined;
    }
    // script is the module itself: an init file is its folder, any other file sits in one.
    let at: string | undefined = isInit ? dir : undefined;
    for (const p of parts.slice(1)) {
      if (p === "Parent") {
        at = at === undefined ? dir : path.dirname(at);
      } else if (at === undefined || !/^\w+$/.test(p)) {
        return undefined;
      } else {
        at = path.join(at, p);
      }
    }
    base = at;
  }
  if (!base) {
    return undefined;
  }
  return [`${base}.luau`, `${base}.lua`, path.join(base, "init.luau"), path.join(base, "init.lua")].find(isFile);
}

export type Side = "client" | "server";

export interface LifecycleHook {
  name: string;
  params: string;
  side?: Side; // undefined: both
  doc: string;
}

/** The hooks the ChainLink bootstrapper calls on Services and Controllers. */
export const lifecycleHooks: LifecycleHook[] = [
  { name: "init", params: "", doc: "Runs once, in `mod.priority` order, before any `start`. Keep it fast; if it errors the module gets no later hooks." },
  { name: "start", params: "", doc: "Runs after every `init`, each in its own thread, so it may yield. Do cross-module work here." },
  { name: "step", params: "time: number, dt: number", doc: "Every `RunService.Stepped`." },
  { name: "beat", params: "dt: number", doc: "Every `RunService.Heartbeat`." },
  { name: "draw", params: "dt: number", side: "client", doc: "Every `RunService.RenderStepped` (client only)." },
  {
    name: "input",
    params: 'input: InputObject, gameProcessed: boolean, phase: "began" | "ended" | "changed"',
    side: "client",
    doc: "`UserInputService` InputBegan / InputEnded / InputChanged (client only).",
  },
  { name: "playerAdded", params: "player: Player", side: "server", doc: "A player joined (also called for players already present). Runs in its own thread; may yield." },
  { name: "playerRemoving", params: "player: Player", side: "server", doc: "A player is leaving. Awaited at shutdown." },
  { name: "characterAdded", params: "player: Player, character: Model", side: "server", doc: "A player's character spawned." },
  { name: "characterRemoving", params: "player: Player, character: Model", side: "server", doc: "A player's character is being removed." },
  { name: "close", params: "", side: "server", doc: "`game:BindToClose`. All `close` hooks run in parallel with 25 s in total." },
];

/** Hooks already defined in a file, so they are not offered again. */
export function definedHooks(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bfunction\s+mod\s*:\s*(\w+)/g)) {
    out.add(m[1]);
  }
  return out;
}

export interface RobloxMetadata {
  services: string[];
  creatable: string[];
}

/** Reads the `--#METADATA#{...}` first line of luau-lsp's globalTypes.d.luau. */
export function parseRobloxMetadata(firstLine: string): RobloxMetadata | undefined {
  const m = /^--#METADATA#(\{.*\})\s*$/.exec(firstLine);
  if (!m) {
    return undefined;
  }
  try {
    const raw = JSON.parse(m[1]);
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return { services: list(raw.SERVICES), creatable: list(raw.CREATABLE_INSTANCES) };
  } catch {
    return undefined;
  }
}

/** Services most games use, listed first. */
export const commonServices = [
  "Players", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "Workspace", "RunService", "UserInputService",
  "TweenService", "HttpService", "DataStoreService", "MarketplaceService", "TextChatService", "SoundService", "Lighting",
  "CollectionService", "ContextActionService", "PathfindingService", "PhysicsService", "TeleportService", "MessagingService",
  "MemoryStoreService", "BadgeService", "GroupService", "PolicyService", "LocalizationService", "GuiService", "StarterGui",
  "StarterPlayer", "StarterPack", "Teams", "Debris", "ContentProvider", "AssetService", "AvatarEditorService", "SocialService",
  "TextService", "VoiceChatService", "ProximityPromptService", "HapticService", "VRService", "ReplicatedFirst", "InsertService",
  "AnalyticsService", "LogService", "ScriptContext", "Chat", "GamepadService", "ExperienceNotificationService", "ConfigService",
];

/** Instance classes most games create, listed first (and the fallback without the API cache). */
export const commonClasses = [
  "Part", "MeshPart", "Model", "Folder", "Attachment", "Weld", "WeldConstraint", "Motor6D", "Sound", "ParticleEmitter",
  "Beam", "Trail", "PointLight", "SpotLight", "Highlight", "Decal", "Texture", "BillboardGui", "SurfaceGui", "ScreenGui",
  "Frame", "TextLabel", "TextButton", "TextBox", "ImageLabel", "ImageButton", "ScrollingFrame", "ViewportFrame", "CanvasGroup",
  "UICorner", "UIStroke", "UIPadding", "UIListLayout", "UIGridLayout", "UIGradient", "UIScale", "UIAspectRatioConstraint",
  "UISizeConstraint", "UIFlexItem", "RemoteEvent", "UnreliableRemoteEvent", "RemoteFunction", "BindableEvent", "BindableFunction",
  "Animation", "Animator", "AnimationController", "Humanoid", "Tool", "ProximityPrompt", "ClickDetector", "DragDetector",
  "AlignPosition", "AlignOrientation", "LinearVelocity", "AngularVelocity", "VectorForce", "Explosion", "ForceField",
  "SpawnLocation", "Seat", "VehicleSeat", "Camera", "IntValue", "NumberValue", "StringValue", "BoolValue", "ObjectValue",
  "CFrameValue", "Vector3Value", "Color3Value", "Configuration", "Team", "Actor", "AudioPlayer", "AudioEmitter",
  "AudioListener", "AudioDeviceOutput", "Wire", "SoundGroup", "Sky", "Atmosphere", "Clouds", "BloomEffect", "BlurEffect",
  "ColorCorrectionEffect", "DepthOfFieldEffect", "SunRaysEffect", "PathfindingModifier", "PathfindingLink", "NoCollisionConstraint",
];

/**
 * The name a file or folder is required by (`use "./name"`), or undefined when it can't be required:
 * Scripts and LocalScripts, init files (they are their folder), hidden files and non-module types.
 */
export function requireName(entry: string, isDir: boolean): string | undefined {
  if (entry.startsWith(".")) {
    return undefined;
  }
  if (isDir) {
    return entry;
  }
  if (/\.(server|client)\.(luau|lua)$/i.test(entry) || /^init\.(luau|lua)$/i.test(entry)) {
    return undefined;
  }
  const m = /^(.+)\.(luau|lua|json)$/i.exec(entry);
  return m ? m[1] : undefined;
}

export interface RootMapping {
  dir: string;
  target: string;
  package?: boolean;
}

export const defaultRoots: RootMapping[] = [
  { dir: "client", target: "StarterPlayer.StarterPlayerScripts" },
  { dir: "server", target: "ServerScriptService" },
  { dir: "shared", target: "ReplicatedStorage.shared" },
  { dir: "prefab", target: "ServerStorage" },
];

/** Roots from chainlink.json; when it lists roots they replace the defaults, like `chainlink serve` does. */
export function parseRoots(chainlinkJson: string | undefined): RootMapping[] {
  if (!chainlinkJson) {
    return defaultRoots;
  }
  try {
    const raw = JSON.parse(chainlinkJson);
    const roots = Array.isArray(raw?.roots) ? raw.roots.filter((r: any) => typeof r?.dir === "string" && typeof r?.target === "string") : [];
    return roots.length > 0 ? roots.map((r: any) => ({ dir: r.dir.replace(/^\.?\/+|\/+$/g, ""), target: r.target, package: !!r.package })) : defaultRoots;
  } catch {
    return defaultRoots;
  }
}

/** Which side a project-relative file runs on, from the root it syncs under. */
export function sideOf(rel: string, roots: RootMapping[]): Side | undefined {
  const root = roots.find((r) => rel === r.dir || rel.startsWith(r.dir + "/"));
  if (!root) {
    return undefined;
  }
  if (/^(StarterPlayer|StarterGui|StarterPack|ReplicatedFirst)\b/.test(root.target)) {
    return "client";
  }
  if (/^(ServerScriptService|ServerStorage)\b/.test(root.target)) {
    return "server";
  }
  return undefined;
}

// ---------- installing the chainlink CLI ----------

/**
 * The ChainLink release asset for a Node platform/arch, e.g. chainlink-darwin-arm64 or
 * chainlink-windows-amd64.exe (the names tool-chainlink's Makefile builds). Undefined when
 * no binary is published for it.
 */
export function chainlinkAssetName(platform: string, arch: string): string | undefined {
  const os = ({ darwin: "darwin", linux: "linux", win32: "windows" } as Record<string, string>)[platform];
  const cpu = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch];
  if (!os || !cpu) {
    return undefined;
  }
  return `chainlink-${os}-${cpu}${os === "windows" ? ".exe" : ""}`;
}

/** The hex SHA-256 from a GitHub release asset digest ("sha256:<hex>"), if it has one. */
export function sha256FromDigest(digest: string | null | undefined): string | undefined {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(digest?.trim() ?? "");
  return m ? m[1].toLowerCase() : undefined;
}

/**
 * Finds a bare command name on a PATH string the way a shell would (PATHEXT on Windows).
 * `isFile` is injected so this stays free of fs.
 */
export function findOnPath(
  command: string,
  env: { PATH?: string; Path?: string; PATHEXT?: string },
  platform: string,
  isFile: (p: string) => boolean,
): string | undefined {
  const win = platform === "win32";
  const sep = win ? ";" : ":";
  const join = (dir: string, name: string) => (dir.endsWith("/") || dir.endsWith("\\") ? dir + name : dir + (win ? "\\" : "/") + name);
  const exts = win ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(sep)) {
    if (!dir) {
      continue;
    }
    for (const ext of exts) {
      const candidate = join(dir.replace(/^"(.*)"$/, "$1"), command + ext);
      if (isFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * The release version from `chainlink version` ("chainlink v0.2.7"). Undefined for builds made
 * from source ("chainlink dev", `git describe` output such as v0.2.2-3-gabc1234), which ChainLink
 * itself never offers to update.
 */
export function parseChainlinkVersion(stdout: string): string | undefined {
  const m = /^chainlink\s+(v?\d+\.\d+\.\d+)\s*$/m.exec(stripAnsi(stdout));
  return m?.[1];
}

// ---------- blade (UI and model previews) ----------

/** True when chain.toml lists blade among its [Tools] (by alias or by repo name). */
export function projectUsesBlade(chain: Pick<ChainToml, "tools"> | undefined): boolean {
  return !!chain?.tools.some((t) => t.alias.toLowerCase() === "blade" || t.repo.toLowerCase().split("/")[1] === "blade");
}

export type BladePreviewKind = "ui" | "model" | "animate" | "texture" | "vfx";

/**
 * What blade can preview in a file: a GUI (.rbxmx, a Vide story), a model (.fbx), an animation
 * (a clip, *.clip.json, or a rig, *.rig.json), a texture spec (a .json in tools/textures/) or an
 * effect spec (a .json in tools/vfx/), found where `blade check` looks for them.
 */
export function bladeKindOf(file: string): BladePreviewKind | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith(".fbx")) {
    return "model";
  }
  if (lower.endsWith(".rbxmx") || isStoryFile(lower)) {
    return "ui";
  }
  if (bladeAnimateRole(lower)) {
    return "animate";
  }
  if (/[\\/]tools[\\/]textures[\\/][^\\/]+\.json$/.test(lower)) {
    return "texture";
  }
  if (/[\\/]tools[\\/]vfx[\\/][^\\/]+\.json$/.test(lower)) {
    return "vfx";
  }
  return undefined;
}

/** Whether a preview of the file opens beside it as a panel (files you edit) rather than as its editor. */
export function bladeOpensInPanel(file: string, kind: BladePreviewKind): boolean {
  return kind === "animate" || kind === "texture" || kind === "vfx" || isStoryFile(file);
}

/** A rig (*.rig.json, rig.json) or a clip (*.clip.json) by its name, as blade check pairs them. */
export function bladeAnimateRole(file: string): "rig" | "clip" | undefined {
  const base = file.split(/[\\/]/).pop()!.toLowerCase();
  if (base === "rig.json" || base.endsWith(".rig.json")) {
    return "rig";
  }
  return base.endsWith(".clip.json") ? "clip" : undefined;
}

/**
 * What a blade JSON file is by its fields, for one named neither as blade check names them nor in
 * its folders: a texture spec has materials, an effect spec emitters or flipbooks, a rig a model
 * and joints, a clip joints of keys.
 */
export function bladeJsonKind(text: string): { kind: "animate" | "texture" | "vfx"; role?: "rig" | "clip" } | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const isMap = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (isMap(obj.materials)) {
    return { kind: "texture" };
  }
  if (isMap(obj.emitters) || isMap(obj.flipbooks)) {
    return { kind: "vfx" };
  }
  if (isMap(obj.joints)) {
    return { kind: "animate", role: typeof obj.model === "string" ? "rig" : "clip" };
  }
  return undefined;
}

/** A Vide story: `Name.story.luau` (or `.lua`), which blade runs in Lune. */
export function isStoryFile(file: string): boolean {
  return /\.story\.luau?$/i.test(file);
}

/**
 * The module paths a Luau file requires with `use "…"`: `./x`, `../x` and `/folder/x`, not
 * services or packages. Comments are skipped.
 */
export function usedModulePaths(source: string): string[] {
  const code = source.replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, "").replace(/--[^\n]*/g, "");
  const out = new Set<string>();
  for (const m of code.matchAll(/\buse\s*\(?\s*(["'])([^"'\n]+)\1/g)) {
    if (/^\.{1,2}\/|^\//.test(m[2])) {
      out.add(m[2]);
    }
  }
  return [...out];
}

/**
 * The file a `use "…"` module path names, or undefined when there is none: `./` and `../` are
 * relative to the file's folder, `/a/b` is ReplicatedStorage.a.b (the root synced there).
 */
export function resolveUsePath(
  spec: string,
  fromFile: string,
  projectRoot: string,
  roots: RootMapping[],
  isFile: (p: string) => boolean,
): string | undefined {
  let base: string;
  if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const [top, ...rest] = spec.split("/").filter(Boolean);
    const root = roots.find((r) => r.target === `ReplicatedStorage.${top}`);
    if (!root || rest.length === 0) {
      return undefined;
    }
    base = path.join(projectRoot, root.dir, ...rest);
  }
  return [`${base}.luau`, `${base}.lua`, path.join(base, "init.luau"), path.join(base, "init.lua")].find(isFile);
}

/** A story that draws a module, and the chain of modules from the story to it. */
export interface StoryUse {
  story: string;
  via: string[]; // modules between the story and the module, story side first
}

/**
 * For every module the stories reach through `use`, the stories that draw it, best first: a
 * story named after the module (App.results.story for Results), then the most direct, then the
 * plainest name (App.story before App.long.story).
 */
export function storiesByModule(stories: string[], deps: (file: string) => string[]): Map<string, StoryUse[]> {
  const found = new Map<string, (StoryUse & { depth: number })[]>();
  for (const story of stories) {
    const parent = new Map<string, string>([[story, ""]]);
    const queue = [story];
    while (queue.length > 0) {
      const file = queue.shift()!;
      for (const dep of deps(file)) {
        if (parent.has(dep)) {
          continue;
        }
        parent.set(dep, file);
        queue.push(dep);
        const via: string[] = [];
        for (let p = file; p !== story; p = parent.get(p)!) {
          via.unshift(p);
        }
        const list = found.get(dep) ?? [];
        list.push({ story, via, depth: via.length });
        found.set(dep, list);
      }
    }
  }
  const out = new Map<string, StoryUse[]>();
  for (const [module, uses] of found) {
    if (isStoryFile(module)) {
      continue;
    }
    const name = path.basename(module).replace(/\.luau?$/i, "").replace(/^init$/i, path.basename(path.dirname(module))).toLowerCase();
    const parts = (story: string) => path.basename(story).toLowerCase().split(".").slice(0, -2);
    const rank = (u: StoryUse & { depth: number }) => [parts(u.story).includes(name) ? 0 : 1, u.depth, parts(u.story).length];
    uses.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || a.story.localeCompare(b.story);
    });
    out.set(module, uses.map(({ story, via }) => ({ story, via })));
  }
  return out;
}

export const bladeDevices = ["desktop", "laptop", "tablet", "phone", "console"] as const;
export const bladeModelViews = ["front", "back", "left", "right", "top", "bottom", "iso"] as const;
export const bladeShadings = ["lit", "color", "normal", "metalness", "roughness", "emissive", "uv"] as const;

export interface BladeUiOptions {
  devices: string[]; // empty means blade's default (desktop, tablet, phone)
  boxes: boolean;
  time: string; // story seconds, comma-separated; empty means settled
  length: number; // seconds of a story's animation to play
}

export interface BladeModelOptions {
  views: string[]; // empty means blade's default (front, right, top, iso)
  shading: string;
  wire: boolean;
  size: number;
}

/** Screen sizes in GUI pixels, as blade lays devices out (blade v0.1.1). */
export const bladeDeviceSizes: Record<string, [number, number]> = {
  desktop: [1920, 1080],
  laptop: [1366, 768],
  tablet: [1024, 768],
  phone: [844, 390],
  console: [1920, 1080],
};

/** Lengths a story's animation can be played for, in seconds. */
export const bladeAnimationLengths = [1, 2, 3, 5] as const;
/** Frames a second in a played animation (blade's clock runs at 60). */
export const bladeAnimationFps = 30;

export interface BladeFrameTask {
  device: string;
  times: number[];
  scale: number; // image pixels per GUI pixel
}

/**
 * How to render length seconds of a story's animation: the frames' times, and blade runs that each
 * draw some of them on one device. Every device's frames are drawn the same height, as tall as
 * keeps all frames within pixelBudget (so the webview holds them comfortably) and at most maxHeight.
 * Each device's frames are split into runs of consecutive times, about two per worker, so runs
 * can go in parallel.
 */
export function bladeAnimationPlan(
  devices: string[],
  length: number,
  opts: { fps?: number; workers?: number; pixelBudget?: number; maxHeight?: number } = {},
): { times: number[]; height: number; tasks: BladeFrameTask[] } {
  const fps = opts.fps ?? bladeAnimationFps;
  const workers = Math.max(1, opts.workers ?? 4);
  const budget = opts.pixelBudget ?? 32_000_000;
  const maxHeight = opts.maxHeight ?? 540;
  const known = devices.filter((d) => (bladeDevices as readonly string[]).includes(d));
  const list = known.length > 0 ? known : ["desktop", "tablet", "phone"];
  const count = Math.max(1, Math.round(Math.max(0, length) * fps)) + 1;
  const times = Array.from({ length: count }, (_, i) => Math.round((i / fps) * 1000) / 1000);
  const aspects = list.reduce((sum, d) => sum + bladeDeviceSizes[d][0] / bladeDeviceSizes[d][1], 0);
  const height = Math.max(90, Math.min(maxHeight, Math.floor(Math.sqrt(budget / (count * aspects)))));
  const runs = Math.max(1, Math.min(count, Math.ceil((workers * 2) / list.length)));
  const per = Math.ceil(count / runs);
  const tasks: BladeFrameTask[] = [];
  for (const device of list) {
    const scale = Math.round((height / bladeDeviceSizes[device][1]) * 1000) / 1000;
    for (let i = 0; i < count; i += per) {
      tasks.push({ device, times: times.slice(i, i + per), scale });
    }
  }
  return { times, height, tasks };
}

/** Arguments for `blade ui render` that draw a run of an animation's frames on one device. */
export function bladeUiFrameArgs(input: string, out: string, opts: BladeUiOptions, task: BladeFrameTask): string[] {
  const args = ["ui", "render", input, "-o", out, "-json", "-device", task.device, "-scale", String(task.scale), "-time", task.times.join(",")];
  if (opts.boxes) {
    args.push("-boxes");
  }
  return args;
}

/**
 * The warnings of an animation's renders, each said once: blade repeats them for every frame
 * ("at 0.5s: …"), so only the first time a warning appears is kept.
 */
export function dedupeTimedWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of warnings) {
    const text = w.replace(/^at \d+(\.\d+)?s: /, "");
    if (!seen.has(text)) {
      seen.add(text);
      out.push(w);
    }
  }
  return out;
}

/** Arguments for `blade ui render`. */
export function bladeUiArgs(input: string, out: string, opts: BladeUiOptions): string[] {
  const args = ["ui", "render", input, "-o", out, "-json"];
  const devices = opts.devices.filter((d) => (bladeDevices as readonly string[]).includes(d));
  if (devices.length > 0) {
    args.push("-device", devices.join(","));
  }
  if (opts.boxes) {
    args.push("-boxes");
  }
  const times = opts.time
    .split(/[\s,]+/)
    .filter((t) => /^\d+(\.\d+)?$/.test(t));
  if (times.length > 0 && isStoryFile(input)) {
    args.push("-time", times.join(","));
  }
  return args;
}

/** A camera turned around the model by dragging: blade's YAW:PITCH view, and its zoom. */
export interface BladeOrbit {
  yaw: number; // degrees; 0 looks at the front (-Z), 90 at the right (+X)
  pitch: number; // degrees, -90 to 90; 90 looks straight down
  zoom: number; // 2 shows half as much
}

/** Where a model preview's camera starts and resets to: blade's iso view. */
export const bladeHomeOrbit: BladeOrbit = { yaw: 45, pitch: 35, zoom: 1 };

/** Keeps an orbit in the range blade takes: yaw in [0, 360), pitch in [-89, 89], zoom in [0.2, 20]. */
export function normalizeOrbit(o: BladeOrbit): BladeOrbit {
  const round = (n: number, step: number) => Math.round(n / step) * step;
  const finite = (n: number, fallback: number) => (Number.isFinite(n) ? n : fallback);
  const yaw = round(((finite(o.yaw, 45) % 360) + 360) % 360, 0.1) % 360;
  const pitch = round(Math.min(89, Math.max(-89, finite(o.pitch, 35))), 0.1);
  const zoom = round(Math.min(20, Math.max(0.2, finite(o.zoom, 1))), 0.01);
  return { yaw: +yaw.toFixed(1), pitch: +pitch.toFixed(1), zoom: +zoom.toFixed(2) };
}

/**
 * Arguments for `blade model render`. With an orbit, one view from that camera replaces the
 * chosen views; `size` overrides the options' size (small frames while dragging).
 */
export function bladeModelArgs(input: string, out: string, opts: BladeModelOptions, camera: { orbit?: BladeOrbit; size?: number } = {}): string[] {
  const args = ["model", "render", input, "-o", out, "-json"];
  const views = opts.views.filter((v) => (bladeModelViews as readonly string[]).includes(v));
  if (camera.orbit) {
    const o = normalizeOrbit(camera.orbit);
    args.push("-view", `${o.yaw}:${o.pitch}`);
    if (o.zoom !== 1) {
      args.push("-zoom", String(o.zoom));
    }
  } else if (views.length > 0) {
    args.push("-view", views.join(","));
  }
  if (opts.shading && opts.shading !== "lit" && (bladeShadings as readonly string[]).includes(opts.shading)) {
    args.push("-shading", opts.shading);
  }
  if (opts.wire) {
    args.push("-wire");
  }
  const size = camera.size ?? opts.size;
  if (size > 0) {
    args.push("-size", String(Math.round(size)));
  }
  return args;
}

export interface BladePanel {
  device?: string;
  rect: [number, number, number, number]; // x, y, width, height in the image
  time?: number; // seconds after the story mounted, for a -time render
}

export interface BladeRender {
  output: string;
  width: number;
  height: number;
  warnings: string[];
  renderer?: string;
  panels: BladePanel[];
}

/**
 * Parses what a `blade … -json` command printed: its result on stdout, or `{"error": …}` on
 * stderr, which is thrown with blade's message. Throws when there is no JSON (only usage text).
 */
export function parseBladeJson(stdout: string, stderr = ""): Record<string, any> {
  const json = (text: string): unknown => {
    // The JSON is the last line that is an object; warnings come before it as plain text.
    for (const line of text.split(/\r?\n/).reverse()) {
      const t = line.trim();
      if (t.startsWith("{")) {
        try {
          return JSON.parse(t);
        } catch {
          // not JSON after all
        }
      }
    }
    return undefined;
  };
  const raw = json(stdout) ?? json(stderr);
  if (typeof raw !== "object" || raw === null) {
    const lines = stripAnsi(stderr + "\n" + stdout)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^warning:/i.test(l));
    throw new Error(lines.at(-1)?.replace(/^error:\s*/i, "") || "blade printed no result");
  }
  const obj = raw as Record<string, any>;
  if (typeof obj.error === "string") {
    throw new Error(obj.error);
  }
  return obj;
}

/** Parses the JSON result of `blade ui render` or `blade model render`. */
export function parseBladeRender(stdout: string, stderr = ""): BladeRender {
  const raw = parseBladeJson(stdout, stderr);
  if (typeof raw.output !== "string") {
    throw new Error("blade printed no output file");
  }
  return {
    output: raw.output,
    width: Number(raw.width) || 0,
    height: Number(raw.height) || 0,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((w: unknown) => typeof w === "string") : [],
    renderer: typeof raw.gpu === "string" ? raw.gpu : typeof raw.renderer === "string" ? raw.renderer : undefined,
    panels: parsePanels(raw.panels),
  };
}

function parsePanels(raw: unknown): BladePanel[] {
  const panels: BladePanel[] = [];
  for (const p of Array.isArray(raw) ? raw : []) {
    const rect = p?.rect;
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((n: unknown) => typeof n === "number")) {
      continue;
    }
    panels.push({
      device: typeof p.device === "string" ? p.device : undefined,
      rect: rect as [number, number, number, number],
      time: typeof p.time === "number" ? p.time : undefined,
    });
  }
  return panels;
}

export interface BladeModelSummary {
  triangles: number;
  vertices: number;
  parts: number;
  size?: [number, number, number];
  units?: string; // the file's units ("cm" for FBX, studs for specs)
  problems: string[];
  warnings: string[];
}

/** The parts of `blade model info -json` a preview shows: counts, size and surface problems. */
export function parseBladeModelInfo(stdout: string, stderr = ""): BladeModelSummary {
  const raw = parseBladeJson(stdout, stderr);
  const size = raw.bounds?.size;
  const problems: string[] = [];
  for (const p of Array.isArray(raw.check?.problems) ? raw.check.problems : []) {
    const where = p.part ? `${p.part}: ` : "";
    problems.push(where + (typeof p.note === "string" ? p.note : String(p.kind ?? "problem")));
  }
  return {
    triangles: Number(raw.triangles) || 0,
    vertices: Number(raw.vertices) || 0,
    parts: Array.isArray(raw.parts) ? raw.parts.length : Array.isArray(raw.meshes) ? raw.meshes.length : 0,
    size: Array.isArray(size) && size.length === 3 && size.every((n: unknown) => typeof n === "number") ? (size as [number, number, number]) : undefined,
    units: typeof raw.units === "string" && raw.units ? raw.units : undefined,
    problems,
    warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((w: unknown) => typeof w === "string") : [],
  };
}

/** A summary of what a preview shows, beside its image: a line for the footer and what's wrong. */
export interface BladeSummary {
  stats: string;
  warnings: string[];
  problems: string[];
  length?: number; // seconds a clip or effect lasts, for playing it
  loop?: boolean; // a looped clip: its end is its start again
}

/**
 * The warnings of extra that known doesn't already say: a render and a check can report the same
 * thing in other words ("the clip keys Tail, which the rig has no joint for, so …"), so warnings
 * that open the same way, up to the first comma or colon, are one.
 */
export function dropRepeatedWarnings(extra: string[], known: string[]): string[] {
  const opening = (w: string) => w.split(/[,:]/)[0].trim().toLowerCase();
  const said = new Set(known.map(opening));
  return extra.filter((w) => !said.has(opening(w)));
}

/** The messages of blade's warnings: strings, or objects with a message. */
export function bladeMessages(list: unknown): string[] {
  const out: string[] = [];
  for (const w of Array.isArray(list) ? list : []) {
    if (typeof w === "string") {
      out.push(w);
    } else if (typeof w?.message === "string") {
      out.push(w.message);
    }
  }
  return out;
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const seconds = (n: number) => `${+n.toFixed(3)}s`;

// ---------- blade animate ----------

export const bladeAnimateViews = ["iso", "front", "back", "left", "right", "top"] as const;
/** Moments a still filmstrip of a clip shows. */
export const bladeAnimateFrames = [1, 3, 5, 8] as const;

export interface BladeAnimateOptions {
  view: string;
  frames: number;
  wire: boolean;
}

/**
 * Arguments for `blade animate render`: a rig at rest, or posed by a clip at frames moments, or
 * (for playing) at the given times and size.
 */
export function bladeAnimateArgs(rig: string, clip: string | undefined, out: string, opts: BladeAnimateOptions, frame?: { times: number[]; size: number }): string[] {
  const args = ["animate", "render", rig, ...(clip ? [clip] : []), "-o", out, "-json"];
  args.push("-view", (bladeAnimateViews as readonly string[]).includes(opts.view) ? opts.view : "iso");
  if (frame) {
    args.push("-time", frame.times.join(","), "-size", String(frame.size));
  } else if (clip && (bladeAnimateFrames as readonly number[]).includes(opts.frames)) {
    args.push("-frames", String(opts.frames));
  }
  if (opts.wire) {
    args.push("-wire");
  }
  return args;
}

/** The rigs and clips among a folder's files, sorted, as blade check pairs them. */
export function bladeAnimateFiles(names: string[]): { rigs: string[]; clips: string[] } {
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  return {
    rigs: sorted.filter((n) => bladeAnimateRole(n) === "rig"),
    clips: sorted.filter((n) => bladeAnimateRole(n) === "clip"),
  };
}

/** The footer of an animation preview, from `blade animate info -json`: the clip's, or the rig's at rest. */
export function parseBladeAnimateInfo(stdout: string, stderr = ""): BladeSummary {
  const raw = parseBladeJson(stdout, stderr);
  const rig = raw.rig ?? {};
  const clip = raw.clip;
  const warnings = [...bladeMessages(rig.warnings), ...bladeMessages(clip?.warnings)];
  const joints = Array.isArray(rig.joints) ? rig.joints.length : 0;
  if (!clip) {
    const meshes = Array.isArray(rig.meshes) ? rig.meshes.length : 0;
    const root = typeof rig.root === "string" && rig.root ? `  ·  root ${rig.root}` : "";
    return { stats: `Rest pose  ·  ${plural(joints, "joint")}  ·  ${plural(meshes, "mesh", "meshes")}${root}`, warnings, problems: [] };
  }
  const length = Number(clip.length) || 0;
  const loop = clip.loop !== false;
  const parts = [
    typeof clip.name === "string" && clip.name ? clip.name : "Clip",
    seconds(length),
    loop ? "loops" : "plays once",
    ...(typeof clip.priority === "string" && clip.priority ? [clip.priority] : []),
    plural(Array.isArray(clip.joints) ? clip.joints.length : 0, "joint"),
    plural(Number(clip.keys) || 0, "key"),
  ];
  const markers = Array.isArray(clip.markers) ? clip.markers.length : 0;
  if (markers > 0) {
    parts.push(plural(markers, "marker"));
  }
  return { stats: parts.join("  ·  "), warnings, problems: [], length, loop };
}

/** The warnings of `blade animate check`, `blade texture check` or `blade vfx check` with -json. */
export function parseBladeCheckWarnings(stdout: string, stderr = ""): string[] {
  return bladeMessages(parseBladeJson(stdout, stderr).warnings);
}

// ---------- blade texture ----------

export const bladeTextureSwatches = ["plane", "sphere", "cube"] as const;
export const bladeTextureShadings = ["lit", "color", "normal", "roughness", "metalness"] as const;

export interface BladeTextureOptions {
  swatches: string[]; // empty means blade's default (plane)
  shading: string;
}

/** Arguments for `blade texture render`: each set a row, each swatch a column. */
export function bladeTextureArgs(spec: string, out: string, opts: BladeTextureOptions, size = 384): string[] {
  const args = ["texture", "render", spec, "-o", out, "-json", "-size", String(size)];
  const swatches = opts.swatches.filter((s) => (bladeTextureSwatches as readonly string[]).includes(s));
  if (swatches.length > 0) {
    args.push("-swatch", swatches.join(","));
  }
  if (opts.shading && opts.shading !== "lit" && (bladeTextureShadings as readonly string[]).includes(opts.shading)) {
    args.push("-shading", opts.shading);
  }
  return args;
}

/** A texture preview's summary, from `blade texture check -json`: its sets, their tile and map size. */
export function parseBladeTextureCheck(stdout: string, stderr = ""): BladeSummary {
  const raw = parseBladeJson(stdout, stderr);
  const sets: any[] = Array.isArray(raw.sets) ? raw.sets : [];
  const names = sets.map((s) => String(s?.name ?? "")).filter(Boolean);
  const studs = [...new Set(sets.map((s) => Number(s?.studs)).filter((n) => n > 0))];
  const sizes = [...new Set(sets.flatMap((s) => (Array.isArray(s?.maps) ? s.maps : [])).map((m: any) => Number(m?.width)).filter((n) => n > 4))];
  const parts = [`${plural(names.length, "set")}${names.length ? `: ${names.join(", ")}` : ""}`];
  if (studs.length > 0) {
    parts.push(`${studs.join(", ")} studs a tile`);
  }
  if (sizes.length > 0) {
    parts.push(`${Math.max(...sizes)} px`);
  }
  const problems = sets.flatMap((s) => (Array.isArray(s?.missing) && s.missing.length > 0 ? [`${s.name}: no ${s.missing.join(", ")} map`] : []));
  return { stats: parts.join("  ·  "), warnings: bladeMessages(raw.warnings), problems };
}

// ---------- blade vfx ----------

export const bladeVfxViews = ["front", "side", "top", "low"] as const;
export const bladeVfxBackdrops = ["dark", "day"] as const;

export interface BladeVfxOptions {
  view: string;
  backdrops: string[]; // empty means blade's default (dark, day)
  flipbooks: boolean; // draw the flipbook sheets instead of the effect
}

/** Arguments for `blade vfx render`: a filmstrip on each backdrop, or (for playing) one backdrop at the given times. */
export function bladeVfxArgs(spec: string, out: string, opts: BladeVfxOptions, frame?: { times: number[]; backdrop: string; size: number }): string[] {
  const args = ["vfx", "render", spec, "-o", out, "-json"];
  if (opts.flipbooks && !frame) {
    return [...args, "-flipbooks"];
  }
  args.push("-view", (bladeVfxViews as readonly string[]).includes(opts.view) ? opts.view : "front");
  if (frame) {
    args.push("-backdrop", frame.backdrop, "-time", frame.times.join(","), "-size", String(frame.size));
    return args;
  }
  const backdrops = opts.backdrops.filter((b) => (bladeVfxBackdrops as readonly string[]).includes(b));
  if (backdrops.length > 0) {
    args.push("-backdrop", backdrops.join(","));
  }
  return args;
}

/** An effect preview's summary, from `blade vfx check -json`: how long it lasts and what it fires. */
export function parseBladeVfxCheck(stdout: string, stderr = ""): BladeSummary {
  const raw = parseBladeJson(stdout, stderr);
  const emitters: any[] = Array.isArray(raw.emitters) ? raw.emitters : [];
  const length = Number(raw.duration) || 0;
  const particles = emitters.reduce((n, e) => n + (Number(e?.particles) || 0), 0);
  const parts = [
    ...(typeof raw.effect === "string" && raw.effect ? [raw.effect] : []),
    seconds(length),
    plural(emitters.length, "emitter"),
    plural(particles, "particle"),
  ];
  return { stats: parts.join("  ·  "), warnings: bladeMessages(raw.warnings), problems: [], length, loop: false };
}

// ---------- playing clips and effects ----------

/** Frames a second, and the most frames, when a clip or effect is played. */
export const bladeStripFps = 30;
export const bladeStripMaxFrames = 240;

export interface BladeStripTask {
  row: string; // the view or backdrop the frames are drawn on
  times: number[];
}

/**
 * How to play length seconds of a clip or effect: the frames' times, at most maxFrames of them,
 * and runs of consecutive times for each row (a view, a backdrop), about two per worker, so runs
 * can go in parallel. A looped clip's end is its start again, so its last frame is left out.
 */
export function bladeStripPlan(
  length: number,
  loop: boolean,
  rows: string[],
  opts: { fps?: number; workers?: number; maxFrames?: number } = {},
): { times: number[]; length: number; tasks: BladeStripTask[] } {
  const fps = opts.fps ?? bladeStripFps;
  const workers = Math.max(1, opts.workers ?? 4);
  const max = Math.max(1, opts.maxFrames ?? bladeStripMaxFrames);
  const spans = Math.max(1, Math.round(Math.max(0, length) * fps));
  const count = Math.min(max, loop ? spans : spans + 1);
  const times = Array.from({ length: count }, (_, i) => Math.round((i / fps) * 1000) / 1000);
  const shown = count < (loop ? spans : spans + 1) ? (count - 1) / fps : length;
  const list = rows.length > 0 ? rows : [""];
  const runs = Math.max(1, Math.min(count, Math.ceil((workers * 2) / list.length)));
  const per = Math.ceil(count / runs);
  const tasks: BladeStripTask[] = [];
  for (const row of list) {
    for (let i = 0; i < count; i += per) {
      tasks.push({ row, times: times.slice(i, i + per) });
    }
  }
  return { times, length: Math.round(shown * 1000) / 1000, tasks };
}

/** Where each of count frames is in a one-row filmstrip of size-pixel pictures, 2 pixels apart, as blade draws them. */
export function bladeStripRects(count: number, size: number, gap = 2): [number, number, number, number][] {
  return Array.from({ length: count }, (_, i) => [i * (size + gap), 0, size, size] as [number, number, number, number]);
}

// ---------- blade check ----------

export const bladeCheckGroups = ["ui", "world", "animate", "texture", "vfx"] as const;
export type BladeCheckGroup = (typeof bladeCheckGroups)[number];

export interface BladeFinding {
  level: "error" | "stale" | "warning" | "skipped";
  check: string;
  files: string[]; // relative to where blade check ran
  devices: string[];
  kind?: string;
  time?: number;
  message: string;
  command: string; // the blade command that reports it on its own (for stale, the one that fixes it)
}

export interface BladeCheckResult {
  ok: boolean;
  counts: Record<string, number>;
  checked: Record<string, number>;
  findings: BladeFinding[];
}

/**
 * Parses `blade check -json`. It exits 1 when something failed, with its result on stdout and an
 * error on stderr; a project with nothing to check is an error alone, which is thrown.
 */
export function parseBladeCheck(stdout: string, stderr = ""): BladeCheckResult {
  const raw = parseBladeJson(stdout, stderr);
  if (!Array.isArray(raw.findings)) {
    throw new Error("blade check printed no findings");
  }
  const levels = ["error", "stale", "warning", "skipped"];
  const findings: BladeFinding[] = [];
  for (const f of raw.findings) {
    if (typeof f?.message !== "string") {
      continue;
    }
    findings.push({
      level: levels.includes(f.level) ? f.level : "warning",
      check: typeof f.check === "string" ? f.check : "",
      files: Array.isArray(f.files) ? f.files.filter((x: unknown) => typeof x === "string") : [],
      devices: Array.isArray(f.devices) ? f.devices.filter((x: unknown) => typeof x === "string") : [],
      kind: typeof f.kind === "string" ? f.kind : undefined,
      time: typeof f.time === "number" ? f.time : undefined,
      message: f.message,
      command: typeof f.command === "string" ? f.command : "",
    });
  }
  const numbers = (o: unknown): Record<string, number> =>
    Object.fromEntries(Object.entries(typeof o === "object" && o !== null ? o : {}).filter(([, v]) => typeof v === "number")) as Record<string, number>;
  return { ok: raw.ok === true, counts: numbers(raw.counts), checked: numbers(raw.checked), findings };
}

/**
 * The check of blade check that covers a file, by its path in the project (with forward slashes),
 * as blade check finds files: stories anywhere, models in prefab/ and scene/, builders in
 * tools/prefabs/ and tools/scene/, clips and rigs anywhere, texture specs in tools/textures/ and
 * maps in assets/textures/, effect specs in tools/vfx/.
 */
export function bladeCheckGroupOf(rel: string): BladeCheckGroup | undefined {
  const lower = rel.toLowerCase().replace(/\\/g, "/");
  if (isStoryFile(lower)) {
    return "ui";
  }
  if (bladeAnimateRole(lower)) {
    return "animate";
  }
  if (/^tools\/textures\/[^/]+\.json$/.test(lower) || /^assets\/textures\/.+_(color|normal|roughness|metalness)\.png$/.test(lower)) {
    return "texture";
  }
  if (/^tools\/vfx\/[^/]+\.json$/.test(lower)) {
    return "vfx";
  }
  if (/^tools\/(prefabs|scene)\/[^/]+\.luau?$/.test(lower) || /^(prefab|scene)\/.+\.rbx(mx?|lx?)$/.test(lower)) {
    return "world";
  }
  return undefined;
}

/** A blade command line as blade prints it, split into arguments: blade quotes with '…' or "…". */
export function splitBladeCommand(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      cur += command.slice(i + 1, end < 0 ? undefined : end);
      i = end < 0 ? command.length : end;
      has = true;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && j + 1 < command.length) {
          j++;
        }
        cur += command[j];
      }
      i = j;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) {
        args.push(cur);
      }
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) {
    args.push(cur);
  }
  return args;
}
