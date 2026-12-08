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
  if (/[.:]\s*\w*$/.test(prefix)) {
    return { kind: "none" };
  }
  return { kind: "code" };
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

export type BladePreviewKind = "ui" | "model";

/** What blade can preview in a file: a GUI (.rbxmx, a Vide story) or a model (.fbx). */
export function bladeKindOf(file: string): BladePreviewKind | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith(".fbx")) {
    return "model";
  }
  if (lower.endsWith(".rbxmx") || isStoryFile(lower)) {
    return "ui";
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
