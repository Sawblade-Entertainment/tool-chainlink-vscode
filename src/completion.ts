import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  CompletionContext,
  LockedAsset,
  ModuleMember,
  RobloxMetadata,
  RootMapping,
  assetState,
  assetTypeOf,
  commonClasses,
  commonServices,
  completionContext,
  definedHooks,
  lifecycleHooks,
  LocalDecl,
  RobloxTypes,
  TypeRef,
  definedFunctions,
  globalType,
  localDeclarations,
  memberDocUrl,
  moduleExports,
  parseChain,
  parseAssetLock,
  parseChainToml,
  parseRobloxTypes,
  parseRobloxMetadata,
  parseRoots,
  requireName,
  resolveRequire,
  resolveUsePath,
  resolveSteps,
  typeDisplayName,
  typeMembers,
  typeRef,
  sideOf,
} from "./lib";
import { Project, Projects } from "./project";

const K = vscode.CompletionItemKind;
const retrigger: vscode.Command = { command: "editor.action.triggerSuggest", title: "Suggest" };

/** Reads a file at most once per change (by mtime), returning undefined when it doesn't exist. */
class FileCache<T> {
  private entries = new Map<string, { mtime: number; value: T | undefined }>();
  constructor(private readonly parse: (text: string) => T | undefined) {}
  get(file: string): T | undefined {
    let mtime: number;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      this.entries.delete(file);
      return undefined;
    }
    const hit = this.entries.get(file);
    if (hit && hit.mtime === mtime) {
      return hit.value;
    }
    let value: T | undefined;
    try {
      value = this.parse(fs.readFileSync(file, "utf8"));
    } catch {
      value = undefined;
    }
    this.entries.set(file, { mtime, value });
    return value;
  }
}

/** The Roblox API cache `chainlink check` downloads for luau-lsp; its first line lists services and creatable classes. */
const robloxTypesFile = path.join(os.homedir(), ".chainlink", "cache", "luau-lsp", "globalTypes.None.d.luau");

/** Where `chainlink install` unpacks packages: <scope>_<name>/<version>/. */
const packagesHome = path.join(os.homedir(), ".chainlink", "packages");

const isFile = (p: string) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

function readFirstLine(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(0, nl) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * IntelliSense for ChainLink's macros: `use "…"` (services, packages, module paths), `new "…"`
 * (instance classes), `asset "…"` (files in assets/), `function mod:` (lifecycle hooks) and `mod.`.
 */
export class MacroCompletionProvider implements vscode.CompletionItemProvider {
  private readonly chainTomls = new FileCache((t) => parseChainToml(t));
  private readonly locks = new FileCache((t) => parseAssetLock(t));
  private readonly rootsFiles = new FileCache((t) => parseRoots(t));
  private readonly luaurcs = new FileCache((t) => {
    const raw = JSON.parse(t);
    return typeof raw?.aliases === "object" && raw.aliases ? (raw.aliases as Record<string, string>) : {};
  });
  private metadata: { mtime: number; value: RobloxMetadata | undefined } | undefined;
  private readonly robloxTypes = new FileCache((t) => parseRobloxTypes(t));
  private luauOnly: RobloxTypes | undefined;
  private readonly modules = new FileCache((t) => t);
  private readonly projectJsons = new FileCache((t) => JSON.parse(t) as { tree?: { $path?: string } });
  private readonly hashes = new Map<string, { mtime: number; size: number; hash: string }>();

  constructor(private readonly projects: Projects) {}

  provideCompletionItems(doc: vscode.TextDocument, pos: vscode.Position): vscode.CompletionItem[] | vscode.CompletionList | undefined {
    const prefix = doc.lineAt(pos.line).text.slice(0, pos.character);
    const ctx = completionContext(prefix);
    const project = this.projects.forUri(doc.uri);
    switch (ctx.kind) {
      case "macro":
        return this.macroItems(ctx, doc, pos, project);
      case "lifecycle":
        return this.hookItems(ctx, doc, pos, project);
      case "modMember":
        return [this.priorityItem(ctx, pos)];
      case "member":
        return this.memberItems(ctx, doc, pos, project);
      case "code":
        return this.codeItems(prefix, doc, pos, project);
      default:
        return undefined;
    }
  }

  // ---------- use / new / asset ----------

  private macroItems(ctx: Extract<CompletionContext, { kind: "macro" }>, doc: vscode.TextDocument, pos: vscode.Position, project: Project | undefined): vscode.CompletionList | undefined {
    // Replace what is typed inside the quotes, and in replace mode the rest of the word up to the closing quote.
    const line = doc.lineAt(pos.line).text;
    const rest = /^[^"'\s]*/.exec(line.slice(pos.character))?.[0] ?? "";
    const range = {
      inserting: new vscode.Range(pos.line, ctx.contentStart, pos.line, pos.character),
      replacing: new vscode.Range(pos.line, ctx.contentStart, pos.line, pos.character + rest.length),
    };
    let items: vscode.CompletionItem[];
    if (ctx.macro === "asset") {
      items = project ? this.assetItems(project) : [];
    } else if (ctx.macro === "new") {
      items = this.classItems(ctx.variable);
    } else if (/^[./@]/.test(ctx.content)) {
      items = this.pathItems(ctx.content, doc, project);
    } else {
      items = [...this.serviceItems(ctx.variable), ...(project ? this.packageItems(project, ctx.variable) : []), ...this.pathStarters()];
    }
    for (const item of items) {
      item.range = range;
    }
    // Path segments narrow as you type, so ask again after each keystroke.
    return new vscode.CompletionList(items, ctx.macro === "use" && /^[./@]/.test(ctx.content));
  }

  private loadMetadata(): RobloxMetadata | undefined {
    let mtime = -1;
    try {
      mtime = fs.statSync(robloxTypesFile).mtimeMs;
    } catch {
      // not downloaded yet: chainlink check fetches it
    }
    if (!this.metadata || this.metadata.mtime !== mtime) {
      const first = mtime >= 0 ? readFirstLine(robloxTypesFile) : undefined;
      this.metadata = { mtime, value: first ? parseRobloxMetadata(first) : undefined };
    }
    return this.metadata.value;
  }

  private serviceItems(variable: string | undefined): vscode.CompletionItem[] {
    const all = this.loadMetadata()?.services ?? commonServices;
    const common = new Set(commonServices);
    const names = [...new Set([...commonServices.filter((s) => all.includes(s) || all === commonServices), ...all])];
    return names.map((name) => {
      const item = new vscode.CompletionItem({ label: name, description: "service" }, K.Class);
      item.detail = `game:GetService("${name}")`;
      item.sortText = `${name === variable ? "00" : common.has(name) ? "1" : "3"}${name}`;
      item.preselect = name === variable;
      return item;
    });
  }

  private packageItems(project: Project, variable: string | undefined): vscode.CompletionItem[] {
    const chain = this.chainTomls.get(path.join(project.root, "chain.toml"));
    const items: vscode.CompletionItem[] = [];
    for (const dep of chain?.packages ?? []) {
      // Packages sync to ReplicatedStorage.packages.<last part of scope/name>.
      const name = dep.repo.split("/").at(-1) ?? dep.alias;
      if (name.includes(".")) {
        continue;
      }
      const item = new vscode.CompletionItem({ label: name, description: dep.version }, K.Module);
      item.detail = `${dep.spec} · ReplicatedStorage.packages.${name}`;
      item.sortText = `${name === variable ? "00" : "05"}${name}`;
      item.preselect = name === variable;
      if (name !== name.toLowerCase()) {
        item.documentation = new vscode.MarkdownString("⚠️ Capitalized names are resolved as Roblox services by `use`; rename the package to lowercase.");
      }
      items.push(item);
    }
    if (chain?.packageName && fs.existsSync(path.join(project.root, "src", "init.luau"))) {
      const item = new vscode.CompletionItem({ label: chain.packageName, description: "this package (src/)" }, K.Module);
      item.detail = `ReplicatedStorage.packages.${chain.packageName}`;
      item.sortText = `2${chain.packageName}`;
      items.push(item);
    }
    return items;
  }

  private pathStarters(): vscode.CompletionItem[] {
    const starters: [string, string][] = [
      ["./", "A module next to this script"],
      ["../", "A module in the parent folder"],
      ["/", "A module under ReplicatedStorage (e.g. /shared/Config)"],
    ];
    return starters.map(([label, detail]) => {
      const item = new vscode.CompletionItem(label, K.Folder);
      item.detail = detail;
      item.sortText = `4${label}`;
      item.command = retrigger;
      return item;
    });
  }

  private classItems(variable: string | undefined): vscode.CompletionItem[] {
    const creatable = this.loadMetadata()?.creatable;
    const common = new Set(commonClasses);
    const names = creatable ? [...new Set([...commonClasses.filter((c) => creatable.includes(c)), ...creatable])] : commonClasses;
    return names.map((name) => {
      const item = new vscode.CompletionItem({ label: name, description: "Instance" }, K.Class);
      item.detail = `Instance.new("${name}")`;
      item.sortText = `${common.has(name) ? "1" : "3"}${name}`;
      const guess = variable && name.toLowerCase() === variable.toLowerCase();
      if (guess) {
        item.preselect = true;
        item.sortText = `0${name}`;
      }
      return item;
    });
  }

  // ---------- module paths ----------

  private pathItems(content: string, doc: vscode.TextDocument, project: Project | undefined): vscode.CompletionItem[] {
    if (doc.uri.scheme !== "file") {
      return [];
    }
    const slash = content.lastIndexOf("/");
    const dirPart = slash >= 0 ? content.slice(0, slash + 1) : "";
    const fileDir = path.dirname(doc.uri.fsPath);

    if (content.startsWith(".")) {
      if (slash < 0) {
        return this.pathStarters().filter((i) => (i.label as string).startsWith("."));
      }
      return this.listModules(path.resolve(fileDir, dirPart), dirPart, doc.uri.fsPath);
    }

    if (content.startsWith("@")) {
      if (!project) {
        return [];
      }
      const aliases = this.luaurcs.get(path.join(project.root, ".luaurc")) ?? {};
      if (slash < 0) {
        return Object.entries(aliases).map(([name, target]) => {
          const item = new vscode.CompletionItem(`@${name}`, K.Folder);
          item.detail = `.luaurc alias → ${target}`;
          item.insertText = `@${name}/`;
          item.filterText = `@${name}/`;
          item.command = retrigger;
          return item;
        });
      }
      const [alias, ...rest] = dirPart.slice(1).split("/").filter(Boolean);
      const target = aliases[alias];
      return target ? this.listModules(path.resolve(project.root, target, ...rest), dirPart, doc.uri.fsPath) : [];
    }

    // "/a/b" -> ReplicatedStorage.a.b
    if (!project) {
      return [];
    }
    const roots = this.rootsFiles.get(path.join(project.root, "chainlink.json")) ?? parseRoots(undefined);
    const segments = dirPart.split("/").filter(Boolean);
    const replicated = this.replicatedFolders(project, roots);
    if (segments.length === 0) {
      return [...replicated.entries()].map(([name, info]) => {
        const item = new vscode.CompletionItem(name, K.Folder);
        item.detail = `ReplicatedStorage.${name}${info.dir ? ` · ${info.dir}/` : ""}`;
        item.insertText = `/${name}/`;
        item.filterText = `/${name}/`;
        item.sortText = name;
        item.command = retrigger;
        return item;
      });
    }
    const top = replicated.get(segments[0]);
    if (!top) {
      return [];
    }
    if (segments[0] === "packages" && segments.length === 1 && top.packages) {
      return top.packages.map((name) => {
        const item = new vscode.CompletionItem(name, K.Module);
        item.detail = `ReplicatedStorage.packages.${name}`;
        item.insertText = `${dirPart}${name}`;
        item.filterText = item.insertText;
        return item;
      });
    }
    return top.dir ? this.listModules(path.join(project.root, top.dir, ...segments.slice(1)), dirPart, doc.uri.fsPath) : [];
  }

  /** Folders directly under ReplicatedStorage that come from this project (sync roots and packages). */
  private replicatedFolders(project: Project, roots: RootMapping[]): Map<string, { dir?: string; packages?: string[] }> {
    const out = new Map<string, { dir?: string; packages?: string[] }>();
    for (const r of roots) {
      const m = /^ReplicatedStorage\.([^.]+)$/.exec(r.target);
      if (m && fs.existsSync(path.join(project.root, r.dir))) {
        out.set(m[1], { dir: r.dir });
      }
    }
    const chain = this.chainTomls.get(path.join(project.root, "chain.toml"));
    const pkgs = (chain?.packages ?? []).map((d) => d.repo.split("/").at(-1) ?? d.alias).filter((n) => !n.includes("."));
    if (chain?.packageName && fs.existsSync(path.join(project.root, "src", "init.luau"))) {
      pkgs.push(chain.packageName);
    }
    if (pkgs.length > 0) {
      out.set("packages", { packages: pkgs });
    }
    return out;
  }

  /** Requireable entries of a folder, inserted as `<dirPart><name>`. */
  private listModules(dir: string, dirPart: string, currentFile: string): vscode.CompletionItem[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items: vscode.CompletionItem[] = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (full === currentFile) {
        continue;
      }
      const isDir = e.isDirectory();
      const name = requireName(e.name, isDir);
      if (!name) {
        continue;
      }
      const isModuleFolder = isDir && (fs.existsSync(path.join(full, "init.luau")) || fs.existsSync(path.join(full, "init.lua")));
      const item = new vscode.CompletionItem(name, isDir && !isModuleFolder ? K.Folder : K.Module);
      item.insertText = `${dirPart}${name}`;
      item.filterText = item.insertText;
      item.detail = isDir ? (isModuleFolder ? `${e.name}/init.luau` : `${e.name}/`) : e.name;
      item.sortText = `${isDir && !isModuleFolder ? "1" : "0"}${name}`;
      if (isDir) {
        // Accepting a folder adds the slash and suggests its contents.
        item.insertText = isModuleFolder ? `${dirPart}${name}` : `${dirPart}${name}/`;
        if (!isModuleFolder) {
          item.command = retrigger;
        }
        item.commitCharacters = ["/"];
      }
      items.push(item);
    }
    return items;
  }

  // ---------- assets ----------

  private assetItems(project: Project): vscode.CompletionItem[] {
    const assetsDir = path.join(project.root, "assets");
    const lock: Record<string, LockedAsset> = this.locks.get(path.join(project.root, "assets.lock.json")) ?? {};
    const items: vscode.CompletionItem[] = [];
    const walk = (dir: string, prefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) {
          continue;
        }
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full, rel);
          continue;
        }
        const type = assetTypeOf(rel);
        if (!type) {
          continue;
        }
        const state = assetState(rel, this.hash(full), lock);
        const entry = lock[rel];
        const item = new vscode.CompletionItem({ label: rel, description: type }, type === "Image" ? K.File : K.Reference);
        item.insertText = rel;
        item.filterText = rel;
        item.detail = state === "uploaded" ? `rbxassetid://${entry?.id}` : state === "changed" ? "Changed since upload: run Upload Assets" : "Not uploaded yet: run Upload Assets";
        item.sortText = `${state === "uploaded" ? "0" : "1"}${rel}`;
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**assets/${rel}** · ${type}\n\n`);
        if (state !== "uploaded") {
          md.appendMarkdown("⚠️ `asset` errors at runtime until this file is uploaded. Use **ChainLink: Upload Assets to Roblox**.\n\n");
        }
        if (type === "Image" && /\.(png|jpe?g|bmp)$/i.test(rel)) {
          md.appendMarkdown(`![${rel}](${vscode.Uri.file(full).toString()}|height=96)`);
        }
        item.documentation = md;
        items.push(item);
      }
    };
    walk(assetsDir, "");
    return items;
  }

  private hash(file: string): string {
    try {
      const st = fs.statSync(file);
      const hit = this.hashes.get(file);
      if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) {
        return hit.hash;
      }
      const hash = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      this.hashes.set(file, { mtime: st.mtimeMs, size: st.size, hash });
      return hash;
    } catch {
      return "";
    }
  }

  // ---------- mod ----------

  private hookItems(ctx: Extract<CompletionContext, { kind: "lifecycle" }>, doc: vscode.TextDocument, pos: vscode.Position, project: Project | undefined): vscode.CompletionItem[] {
    const defined = definedHooks(doc.getText());
    const rel = project ? path.relative(project.root, doc.uri.fsPath).split(path.sep).join("/") : "";
    const roots = project ? (this.rootsFiles.get(path.join(project.root, "chainlink.json")) ?? parseRoots(undefined)) : [];
    const side = sideOf(rel, roots) ?? (/Controller\.luau$/.test(rel) ? "client" : /Service\.luau$/.test(rel) ? "server" : undefined);
    const after = doc.lineAt(pos.line).text.slice(pos.character);
    const wordEnd = pos.character + (/^\w*/.exec(after)?.[0].length ?? 0);
    const range = new vscode.Range(pos.line, ctx.start, pos.line, wordEnd);
    const restOfLine = doc.lineAt(pos.line).text.slice(wordEnd).trim();
    return lifecycleHooks
      .filter((h) => !defined.has(h.name) && (!side || !h.side || h.side === side))
      .map((h, i) => {
        const item = new vscode.CompletionItem({ label: h.name, detail: `(${h.params})`, description: "ChainLink hook" }, K.Method);
        item.range = range;
        item.sortText = String(i).padStart(2, "0");
        item.documentation = new vscode.MarkdownString(h.doc + (h.side ? `\n\n*${h.side} only*` : ""));
        // Write the whole function when nothing follows on the line; otherwise just the name.
        item.insertText = restOfLine ? h.name : new vscode.SnippetString(`${h.name}(${h.params.replace(/[$}\\]/g, "\\$&")})\n\t$0\nend`);
        return item;
      });
  }

  private priorityItem(ctx: Extract<CompletionContext, { kind: "modMember" }>, pos: vscode.Position): vscode.CompletionItem {
    const item = new vscode.CompletionItem({ label: "priority", description: "ChainLink" }, K.Property);
    item.range = new vscode.Range(pos.line, ctx.start, pos.line, pos.character);
    item.insertText = new vscode.SnippetString("priority = ${1:0}");
    item.documentation = new vscode.MarkdownString("Init order: lower runs `init` first (default 0); ties go by name.");
    return item;
  }

  // ---------- members of use / new locals ----------

  /** Roblox's types from luau-lsp's cache, or Luau's own libraries alone until `chainlink check` has fetched it. */
  private types(): RobloxTypes {
    return this.robloxTypes.get(robloxTypesFile) ?? (this.luauOnly ??= parseRobloxTypes(""));
  }

  private memberItems(ctx: Extract<CompletionContext, { kind: "member" }>, doc: vscode.TextDocument, pos: vscode.Position, project: Project | undefined): vscode.CompletionItem[] | undefined {
    const chain = parseChain(ctx.chain);
    if (!chain) {
      return undefined;
    }
    const decls = localDeclarations(doc.getText(new vscode.Range(0, 0, pos.line, 0)));
    const target = this.chainTarget(chain, decls, doc, project, 0);
    if (!target) {
      return undefined;
    }
    const after = doc.lineAt(pos.line).text.slice(pos.character);
    const range = new vscode.Range(pos.line, ctx.start, pos.line, pos.character + (/^\w*/.exec(after)?.[0].length ?? 0));
    const items = "module" in target ? this.moduleMemberItems(target.module, ctx.op) : this.typeMemberItems(target, ctx.op);
    for (const item of items ?? []) {
      item.range = range;
    }
    return items;
  }

  /** What a chain such as `RunService.Heartbeat` or `game:GetService("Players").LocalPlayer` gives: a Roblox type or a module file. */
  private chainTarget(chain: NonNullable<ReturnType<typeof parseChain>>, decls: Map<string, LocalDecl>, doc: vscode.TextDocument, project: Project | undefined, depth: number): TypeRef | { module: string } | undefined {
    const db = this.types();
    const decl = decls.get(chain.root);
    let start: TypeRef | undefined;
    if (!decl) {
      start = globalType(db, chain.root, chain.rootArgs);
    } else if (chain.rootArgs !== undefined) {
      return undefined;
    } else if ("macro" in decl) {
      if (decl.macro === "new" || /^[A-Z]/.test(decl.spec)) {
        start = { name: decl.spec };
      } else {
        const file = this.usedFile(decl.spec, doc, project);
        return file && chain.steps.length === 0 ? { module: file } : undefined;
      }
    } else if ("type" in decl) {
      start = typeRef(decl.type.replace(/^Enum\.(\w+)$/, "Enum$1"));
    } else if (depth < 4) {
      // local x = a.b.c: work out a.b.c first (without x itself, so `local x = x.Parent` ends).
      const inner = parseChain(decl.expr);
      const rest = new Map(decls);
      rest.delete(chain.root);
      const t = inner ? this.chainTarget(inner, rest, doc, project, depth + 1) : undefined;
      if (t && "module" in t) {
        return chain.steps.length === 0 ? t : undefined;
      }
      start = t;
    }
    return resolveSteps(db, start, chain.steps);
  }

  private typeMemberItems(ref: TypeRef, op: "." | ":"): vscode.CompletionItem[] | undefined {
    const db = this.types();
    if (!db.types.has(ref.name)) {
      return undefined;
    }
    const isEnum = (t: string) => /^Enum\w+_INTERNAL$/.test(typeRef(t)?.name ?? "");
    return typeMembers(db, ref)
      .filter(({ member }) => (op === ":") === (member.kind === "method") && !member.name.startsWith("__"))
      .map(({ member, owner }) => {
        const callable = member.kind === "method" || member.kind === "function";
        const params = typeDisplayName(db, member.type);
        const ownerName = typeDisplayName(db, owner);
        const kind = callable
          ? member.kind === "method" ? K.Method : K.Function
          : member.kind === "event" ? K.Event : isEnum(member.type) ? K.Enum : /^Enum\w+_INTERNAL$/.test(owner) ? K.EnumMember : K.Property;
        const shownType = typeDisplayName(db, member.type);
        const item = new vscode.CompletionItem(
          { label: member.name, detail: callable ? `(${params})` : kind === K.Enum || kind === K.EnumMember ? undefined : `: ${shownType}`, description: ownerName },
          kind,
        );
        const sep = member.kind === "method" ? ":" : ".";
        const more = member.overloads ? ` (+${member.overloads} overload${member.overloads > 1 ? "s" : ""})` : "";
        item.detail = callable
          ? `${ownerName}${sep}${member.name}(${params})${member.returns ? `: ${typeDisplayName(db, member.returns)}` : ""}${more}`
          : `${ownerName}.${member.name}${kind === K.EnumMember ? "" : `: ${shownType}`}`;
        item.sortText = `${member.deprecated ? "9" : owner === ref.name ? "0" : "1"}${member.name}`;
        if (member.deprecated) {
          item.tags = [vscode.CompletionItemTag.Deprecated];
        }
        const url = memberDocUrl(db, owner, member);
        if (url) {
          item.documentation = new vscode.MarkdownString(`[${ownerName}${sep}${member.name}](${url})`);
        }
        return item;
      });
  }

  /** Plain words: locals and functions of the file, Roblox and Luau globals, and the macro snippets. */
  private codeItems(prefix: string, doc: vscode.TextDocument, pos: vscode.Position, project: Project | undefined): vscode.CompletionItem[] | undefined {
    if (/\b(?:local|function)\s+[\w\s,]*$/.test(prefix) || (/\bfor\s+[\w\s,]*$/.test(prefix) && !/\bin\b/.test(prefix))) {
      return undefined; // naming something new
    }
    const items: vscode.CompletionItem[] = project ? this.macroSnippets() : [];
    const seen = new Set<string>();
    const before = doc.getText(new vscode.Range(0, 0, pos.line, 0));
    for (const [name, decl] of [...localDeclarations(before)].reverse()) {
      if (seen.has(name)) {
        continue;
      }
      seen.add(name);
      const item = new vscode.CompletionItem({ label: name, description: "macro" in decl ? `${decl.macro} "${decl.spec}"` : "type" in decl ? decl.type : undefined }, K.Variable);
      item.sortText = `0${name}`;
      items.push(item);
    }
    for (const name of definedFunctions(doc.getText())) {
      if (!seen.has(name)) {
        seen.add(name);
        const item = new vscode.CompletionItem(name, K.Function);
        item.sortText = `0${name}`;
        items.push(item);
      }
    }
    const db = this.types();
    for (const [name, g] of db.globals) {
      if (seen.has(name) || g.deprecated) {
        continue;
      }
      const isTable = g.type.startsWith("global ");
      const lib = isTable && /^[a-z]/.test(name);
      const item = new vscode.CompletionItem(
        { label: name, detail: g.kind === "function" ? `(${g.type})` : isTable ? undefined : `: ${typeDisplayName(db, g.type)}`, description: lib ? "library" : "global" },
        g.kind === "function" ? K.Function : lib ? K.Module : isTable || name === "Enum" ? K.Class : K.Variable,
      );
      item.detail = g.kind === "function" ? `${name}(${g.type})${g.returns ? `: ${g.returns}` : ""}` : `${name}: ${typeDisplayName(db, g.type)}`;
      item.sortText = `2${name}`;
      items.push(item);
    }
    return items;
  }

  /** The file a `use "…"` module or package spec loads, if it is on disk. */
  private usedFile(spec: string, doc: vscode.TextDocument, project: Project | undefined): string | undefined {
    if (doc.uri.scheme !== "file") {
      return undefined;
    }
    if (spec.startsWith(".")) {
      return resolveUsePath(spec, doc.uri.fsPath, project?.root ?? "", [], isFile);
    }
    if (!project) {
      return undefined;
    }
    if (spec.startsWith("@")) {
      const [alias, ...rest] = spec.slice(1).split("/");
      const target = (this.luaurcs.get(path.join(project.root, ".luaurc")) ?? {})[alias];
      return target ? resolveUsePath(`./${rest.join("/")}`, path.join(project.root, target, "_"), project.root, [], isFile) : undefined;
    }
    if (spec.startsWith("/")) {
      const roots = this.rootsFiles.get(path.join(project.root, "chainlink.json")) ?? parseRoots(undefined);
      const [top, name, ...more] = spec.split("/").filter(Boolean);
      return top === "packages" && name && more.length === 0 ? this.packageFile(name, project) : resolveUsePath(spec, doc.uri.fsPath, project.root, roots, isFile);
    }
    return this.packageFile(spec, project);
  }

  /** The entry module of a package from chain.toml, as `chainlink install` unpacked it. */
  private packageFile(name: string, project: Project): string | undefined {
    const chain = this.chainTomls.get(path.join(project.root, "chain.toml"));
    if (chain?.packageName === name) {
      return [path.join(project.root, "src", "init.luau"), path.join(project.root, "src", "init.lua")].find(isFile);
    }
    const dep = chain?.packages.find((d) => (d.repo.split("/").at(-1) ?? d.alias) === name);
    if (!dep || !dep.repo.includes("/")) {
      return undefined;
    }
    const dir = path.join(packagesHome, dep.repo.replace("/", "_"), dep.version);
    const tree = this.projectJsons.get(path.join(dir, "default.project.json"))?.tree?.$path;
    const bases = [...(typeof tree === "string" ? [path.join(dir, tree)] : []), path.join(dir, "src"), dir];
    for (const base of bases) {
      const hit = [base, `${base}.luau`, `${base}.lua`, path.join(base, "init.luau"), path.join(base, "init.lua")].find((p) => /\.luau?$/.test(p) && isFile(p));
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }

  private moduleMemberItems(file: string, op: "." | ":"): vscode.CompletionItem[] | undefined {
    let members: ModuleMember[] = [];
    // Follow modules that return what they require, a few levels deep.
    for (let hop = 0, at: string | undefined = file; at && hop < 4; hop++) {
      const text = this.modules.get(at);
      if (text === undefined) {
        return undefined;
      }
      const wrapped = /(?:Service|Controller)\.luau?$/.test(at);
      const exp = moduleExports(text, wrapped);
      members = exp.members;
      if (wrapped) {
        // The bootstrapper calls these; other modules don't.
        const hooks = new Set([...lifecycleHooks.map((h) => h.name), "priority"]);
        members = members.filter((m) => !hooks.has(m.name));
      }
      file = at;
      at = exp.reexport ? resolveRequire(exp.reexport, at, isFile) : undefined;
    }
    const source = path.basename(file).replace(/^init\.luau?$/, path.basename(path.dirname(file)) + "/").replace(/\.luau?$/, "");
    return members
      .filter((m) => (op === ":") === (m.kind === "method"))
      .map((m) => {
        const callable = m.kind !== "field";
        const item = new vscode.CompletionItem(
          { label: m.name, detail: callable ? `(${m.params ?? ""})` : m.value ? ` = ${m.value}` : undefined, description: source },
          m.kind === "method" ? K.Method : m.kind === "function" ? K.Function : K.Field,
        );
        item.sortText = `${m.name.startsWith("_") ? "1" : "0"}${m.name}`;
        if (m.doc) {
          item.documentation = new vscode.MarkdownString(m.doc);
        }
        return item;
      });
  }

  // ---------- snippets ----------

  private macroSnippets(): vscode.CompletionItem[] {
    const make = (label: string, body: string, doc: string) => {
      const item = new vscode.CompletionItem({ label, description: "ChainLink" }, K.Snippet);
      item.insertText = new vscode.SnippetString(body);
      item.documentation = new vscode.MarkdownString(doc);
      item.command = retrigger;
      return item;
    };
    return [
      make("use", 'use "$1"', "`use \"Players\"` → service · `use \"pkg\"` → package · `use \"./x\"` / `use \"/shared/x\"` → module"),
      make("new", 'new "$1"', '`new "Part"` → `Instance.new("Part")`'),
      make("asset", 'asset "$1"', '`asset "ui/icon.png"` → `"rbxassetid://…"` from assets.lock.json'),
    ];
  }
}

export function registerCompletions(projects: Projects): vscode.Disposable {
  const selector: vscode.DocumentSelector = [
    { language: "luau", scheme: "file" },
    { language: "lua", scheme: "file" },
    { language: "luau", scheme: "untitled" },
  ];
  return vscode.languages.registerCompletionItemProvider(selector, new MacroCompletionProvider(projects), '"', "'", "/", ".", ":", "@");
}
