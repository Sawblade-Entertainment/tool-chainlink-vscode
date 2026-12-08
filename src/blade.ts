import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { output } from "./cli";
import {
  BladeModelOptions,
  BladeModelSummary,
  BladePreviewKind,
  BladeUiOptions,
  bladeDevices,
  bladeKindOf,
  bladeModelArgs,
  bladeModelViews,
  bladeShadings,
  bladeUiArgs,
  findOnPath,
  isStoryFile,
  parseChainToml,
  parseBladeModelInfo,
  parseBladeRender,
  projectUsesBlade,
  stripAnsi,
} from "./lib";
import { Projects } from "./project";

const modelViewType = "chainlink.bladeModel";
const uiViewType = "chainlink.bladeUi";
const exe = process.platform === "win32" ? "blade.exe" : "blade";

/** The blade executable: the `chainlink.blade.path` setting, else ~/.chainlink/bin, else PATH. */
export function bladePath(): string {
  const configured = vscode.workspace.getConfiguration("chainlink").get<string>("blade.path", "blade").trim() || "blade";
  if (configured !== "blade") {
    return configured.startsWith("~") ? path.join(os.homedir(), configured.slice(1)) : configured;
  }
  const home = path.join(os.homedir(), ".chainlink", "bin", exe);
  return fs.existsSync(home) ? home : configured;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Whether the blade executable can be found (without running it). */
export function bladeInstalled(): boolean {
  const bin = bladePath();
  if (path.isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) {
    return isFile(bin);
  }
  return !!findOnPath(bin, process.env, process.platform, isFile);
}

interface BladeRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

class BladeNotFoundError extends Error {}

function runBlade(args: string[], cwd: string, track: (child: cp.ChildProcess) => void): Promise<BladeRun> {
  const bin = bladePath();
  output.appendLine(`> blade ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    let child: cp.ChildProcess;
    try {
      child = cp.spawn(bin, args, { cwd, env: { ...process.env, NO_COLOR: "1", TERM: "dumb" }, windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    track(child);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "ENOENT" ? new BladeNotFoundError(`Could not run "${bin}".`) : err),
    );
    child.on("close", (code) => {
      // Warnings show in the preview; keep the output channel for failures.
      const text = stripAnsi(stderr).trim();
      if (text && code !== 0) {
        output.appendLine(text);
      }
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end();
  });
}

const defaultUi: BladeUiOptions = { devices: [], boxes: false, time: "" };
const defaultModel: BladeModelOptions = { views: [], shading: "lit", wire: false, size: 512 };

/**
 * Previews GUIs (.rbxmx files and Vide stories) with `blade ui render` and models (.fbx) with
 * `blade model render`, when blade is in the project's [Tools] or installed.
 */
export class BladePreviews implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly panels = new Map<string, Preview>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly projects: Projects,
  ) {
    const editor = (kind: BladePreviewKind): vscode.CustomReadonlyEditorProvider => ({
      openCustomDocument: (uri) => ({ uri, dispose: () => undefined }),
      resolveCustomEditor: (doc, panel) => {
        this.attach(panel, doc.uri, kind);
      },
    });
    const webviewOptions = { retainContextWhenHidden: true };
    this.disposables.push(
      vscode.window.registerCustomEditorProvider(modelViewType, editor("model"), { webviewOptions }),
      vscode.window.registerCustomEditorProvider(uiViewType, editor("ui"), { webviewOptions }),
      vscode.commands.registerCommand("chainlink.blade.preview", (uri?: vscode.Uri) => this.preview(uri)),
      projects.onDidChange(() => this.updateContext()),
      // blade may have been installed from a terminal meanwhile.
      vscode.window.onDidChangeWindowState((s) => s.focused && this.updateContext()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("chainlink.blade.path") || e.affectsConfiguration("chainlink.path")) {
          this.updateContext();
        }
      }),
    );
    this.updateContext();
  }

  /** Sets `chainlink.bladeAvailable`, which shows the preview buttons. */
  updateContext(): void {
    const available = bladeInstalled() || projectUsesBlade(this.projects.chain);
    void vscode.commands.executeCommand("setContext", "chainlink.bladeAvailable", available);
  }

  /** Opens a preview of uri (or the active editor's file) beside it. */
  async preview(uri?: vscode.Uri): Promise<void> {
    const target = uri instanceof vscode.Uri ? uri : activeUri();
    const kind = target && bladeKindOf(target.fsPath);
    if (!target || !kind) {
      void vscode.window.showInformationMessage("blade previews .rbxmx GUIs, Vide stories (*.story.luau) and .fbx models. Open one first.");
      return;
    }
    const column = vscode.window.activeTextEditor?.document.uri.toString() === target.toString() ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
    if (!isStoryFile(target.fsPath)) {
      await vscode.commands.executeCommand("vscode.openWith", target, kind === "model" ? modelViewType : uiViewType, column);
      return;
    }
    const existing = this.panels.get(target.fsPath);
    if (existing) {
      existing.panel.reveal(column, true);
      existing.refresh();
      return;
    }
    const panel = vscode.window.createWebviewPanel(uiViewType + ".story", `Preview ${path.basename(target.fsPath)}`, { viewColumn: column, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    });
    this.attach(panel, target, "ui");
  }

  private attach(panel: vscode.WebviewPanel, uri: vscode.Uri, kind: BladePreviewKind): void {
    const preview = new Preview(panel, uri, kind, this.context.globalState, this.projects);
    const key = uri.fsPath;
    if (isStoryFile(key)) {
      this.panels.set(key, preview);
    }
    panel.onDidDispose(() => {
      if (this.panels.get(key) === preview) {
        this.panels.delete(key);
      }
      preview.dispose();
    });
  }

  dispose(): void {
    for (const p of this.panels.values()) {
      p.panel.dispose();
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

function activeUri(): vscode.Uri | undefined {
  const doc = vscode.window.activeTextEditor?.document.uri;
  if (doc) {
    return doc;
  }
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText ? input.uri : undefined;
}

type FromWebview =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "options"; options: BladeUiOptions | BladeModelOptions }
  | { type: "action"; id: "install" | "addTool" | "settings" | "output" | "openDefault" };

/** One preview: a webview showing blade's render of a file, redrawn when the file changes. */
class Preview implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private options: BladeUiOptions | BladeModelOptions;
  private child: cp.ChildProcess | undefined;
  private running = false;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly out: string;

  constructor(
    readonly panel: vscode.WebviewPanel,
    private readonly uri: vscode.Uri,
    private readonly kind: BladePreviewKind,
    private readonly state: vscode.Memento,
    private readonly projects: Projects,
  ) {
    const saved = state.get<Partial<BladeUiOptions & BladeModelOptions>>(`chainlink.blade.${kind}`) ?? {};
    this.options = kind === "ui" ? { ...defaultUi, ...pick(saved, defaultUi) } : { ...defaultModel, ...pick(saved, defaultModel) };
    // Unique per panel: the same file can be previewed in two editor groups.
    this.out = path.join(os.tmpdir(), "chainlink-blade", `${crypto.randomBytes(8).toString("hex")}.png`);

    panel.webview.options = { enableScripts: true, localResourceRoots: [] };
    panel.webview.html = previewHtml(panel.webview, kind, isStoryFile(uri.fsPath));

    const dir = path.dirname(uri.fsPath);
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), path.basename(uri.fsPath)));
    this.disposables.push(
      watcher,
      watcher.onDidChange(() => this.schedule()),
      watcher.onDidCreate(() => this.schedule()),
      panel.webview.onDidReceiveMessage((m: FromWebview) => void this.onMessage(m)),
    );
    if (isStoryFile(uri.fsPath)) {
      // A story runs the project's code: redraw when any of it is saved.
      const root = this.projectRoot();
      this.disposables.push(
        vscode.workspace.onDidSaveTextDocument((doc) => {
          const f = doc.uri.fsPath;
          if (doc.uri.fsPath !== uri.fsPath && f.startsWith(root + path.sep) && /\.(luau?|toml|json)$/i.test(f)) {
            this.schedule();
          }
        }),
      );
    }
  }

  private projectRoot(): string {
    return this.projects.forUri(this.uri)?.root ?? path.dirname(this.uri.fsPath);
  }

  private post(message: unknown): void {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  private async onMessage(m: FromWebview): Promise<void> {
    switch (m.type) {
      case "ready":
        this.post({ type: "init", options: this.options, file: vscode.workspace.asRelativePath(this.uri) });
        this.refresh();
        break;
      case "refresh":
        this.refresh();
        break;
      case "options":
        this.options = m.options;
        void this.state.update(`chainlink.blade.${this.kind}`, m.options);
        this.refresh();
        break;
      case "action":
        switch (m.id) {
          case "install":
            await vscode.commands.executeCommand("chainlink.install");
            this.refresh();
            break;
          case "addTool":
            await vscode.commands.executeCommand("chainlink.addTool");
            break;
          case "settings":
            await vscode.commands.executeCommand("workbench.action.openSettings", "chainlink.blade.path");
            break;
          case "output":
            output.show(true);
            break;
          case "openDefault":
            await vscode.commands.executeCommand("vscode.openWith", this.uri, "default");
            break;
        }
        break;
    }
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), 150);
  }

  /** Renders now, or once the render in flight finishes. */
  refresh(): void {
    if (this.disposed) {
      return;
    }
    if (this.running) {
      this.again = true;
      return;
    }
    void this.render();
  }

  private async render(): Promise<void> {
    this.running = true;
    this.again = false;
    this.post({ type: "rendering" });
    try {
      await this.renderOnce();
    } finally {
      this.running = false;
      if (this.again && !this.disposed) {
        void this.render();
      }
    }
  }

  private async renderOnce(): Promise<void> {
    if (!bladeInstalled()) {
      this.showMissing();
      return;
    }
    const cwd = this.projectRoot();
    const input = this.uri.fsPath;
    fs.mkdirSync(path.dirname(this.out), { recursive: true });
    const track = (c: cp.ChildProcess) => (this.child = c);
    const args = this.kind === "ui" ? bladeUiArgs(input, this.out, this.options as BladeUiOptions) : bladeModelArgs(input, this.out, this.options as BladeModelOptions);
    try {
      const [res, info] = await Promise.all([
        runBlade(args, cwd, track),
        this.kind === "model" ? runBlade(["model", "info", input, "-json"], cwd, () => undefined) : Promise.resolve(undefined),
      ]);
      if (this.disposed) {
        return;
      }
      const render = parseBladeRender(res.stdout, res.stderr);
      const image = fs.readFileSync(render.output).toString("base64");
      fs.rm(render.output, { force: true }, () => undefined);
      let summary: BladeModelSummary | undefined;
      if (info) {
        try {
          summary = parseBladeModelInfo(info.stdout, info.stderr);
        } catch (err) {
          output.appendLine(`blade model info: ${err instanceof Error ? err.message : err}`);
        }
      }
      this.post({
        type: "result",
        image: `data:image/png;base64,${image}`,
        width: render.width,
        height: render.height,
        warnings: render.warnings,
        renderer: render.renderer,
        info: summary,
      });
    } catch (err) {
      if (this.disposed) {
        return;
      }
      if (err instanceof BladeNotFoundError) {
        this.showMissing();
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: "error", message, actions: [{ id: "output", label: "Show Output" }] });
    }
  }

  private showMissing(): void {
    const listed = this.projectListsBlade();
    const actions = listed
      ? [{ id: "install", label: "Install Tools and Packages" }]
      : [
          { id: "addTool", label: "Add Tool…" },
          { id: "settings", label: "Set blade Path…" },
        ];
    if (this.kind === "model") {
      actions.push({ id: "openDefault", label: "Open Without Preview" });
    }
    this.post({
      type: "error",
      message: listed
        ? "blade is in this project's chain.toml but isn't installed yet. Install the project's tools to preview this file."
        : `blade isn't installed, so this file can't be previewed. Add blade to chain.toml's [Tools], or set "chainlink.blade.path".`,
      actions,
    });
  }

  /** Whether the chain.toml of the project holding this file lists blade in [Tools]. */
  private projectListsBlade(): boolean {
    const project = this.projects.forUri(this.uri);
    if (!project) {
      return false;
    }
    try {
      return projectUsesBlade(parseChainToml(fs.readFileSync(path.join(project.root, "chain.toml"), "utf8")));
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.child?.kill();
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

/** The keys of saved that defaults also has, with the same type. */
function pick<T extends object>(saved: Record<string, unknown>, defaults: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(defaults)) {
    const s = saved[k];
    if (s !== undefined && (Array.isArray(v) ? Array.isArray(s) : typeof s === typeof v)) {
      (out as Record<string, unknown>)[k] = s;
    }
  }
  return out;
}

export function previewHtml(webview: vscode.Webview, kind: BladePreviewKind, story: boolean): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const csp = `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
  const checks = (name: string, values: readonly string[]) =>
    values.map((v) => `<label><input type="checkbox" name="${name}" value="${v}"> ${v}</label>`).join("");
  const controls =
    kind === "ui"
      ? `<span class="group" title="Screens to draw on (none: desktop, tablet and phone)">${checks("devices", bladeDevices)}</span>
         <label title="Outline every element and label it with its name"><input type="checkbox" id="boxes"> boxes</label>
         ${story ? `<label title="Seconds after the story mounts; several (0,0.1,0.2) make a filmstrip. Empty: settled">time <input type="text" id="time" placeholder="settled" size="10"></label>` : ""}`
      : `<span class="group" title="Views to render (none: front, right, top and iso)">${checks("views", bladeModelViews)}</span>
         <label>shading <select id="shading">${bladeShadings.map((s) => `<option>${s}</option>`).join("")}</select></label>
         <label title="Draw polygon edges"><input type="checkbox" id="wire"> wire</label>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  body { padding: 0; margin: 0; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  header { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; padding: 8px 12px;
    background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
  header .file { font-weight: 600; margin-right: auto; }
  .group { display: inline-flex; gap: 8px; flex-wrap: wrap; }
  label { white-space: nowrap; display: inline-flex; align-items: center; gap: 3px; }
  input[type=text], select { background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); padding: 2px 4px; }
  button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 4px 10px; cursor: pointer; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  #status { opacity: 0.75; min-width: 6em; }
  main { padding: 12px; }
  #image { max-width: 100%; cursor: zoom-in; display: none; image-rendering: auto; }
  #image.actual { max-width: none; cursor: zoom-out; }
  #info { margin: 0 0 8px; opacity: 0.85; }
  #error { display: none; padding: 10px 12px; border-left: 3px solid var(--vscode-errorForeground);
    background: var(--vscode-inputValidation-errorBackground, transparent); margin-bottom: 12px; white-space: pre-wrap; }
  #error .actions { margin-top: 8px; display: flex; gap: 8px; }
  ul { padding-left: 18px; margin: 4px 0 12px; }
  li { margin: 3px 0; }
  h3 { font-size: 1em; margin: 14px 0 4px; }
  .warn { color: var(--vscode-editorWarning-foreground); }
</style>
</head>
<body>
<header>
  <span class="file" id="file"></span>
  ${controls}
  <span id="status"></span>
  <button id="refresh" class="secondary" title="Render again">Refresh</button>
</header>
<main>
  <div id="error"><div id="message"></div><div class="actions" id="actions"></div></div>
  <p id="info"></p>
  <img id="image" alt="blade render">
  <div id="lists"></div>
</main>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const kind = ${JSON.stringify(kind)};
  const $ = (id) => document.getElementById(id);
  let options;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const list = (title, items, cls) => items.length ? '<h3 class="' + cls + '">' + esc(title) + '</h3><ul>' + items.map((i) => '<li>' + esc(i) + '</li>').join('') + '</ul>' : '';

  function readOptions() {
    const checked = (name) => [...document.querySelectorAll('input[name="' + name + '"]:checked')].map((e) => e.value);
    if (kind === "ui") {
      return { devices: checked("devices"), boxes: $("boxes").checked, time: $("time") ? $("time").value.trim() : "" };
    }
    return { views: checked("views"), shading: $("shading").value, wire: $("wire").checked, size: options.size };
  }

  function showOptions(o) {
    const set = (name, values) => document.querySelectorAll('input[name="' + name + '"]').forEach((e) => (e.checked = values.includes(e.value)));
    if (kind === "ui") {
      set("devices", o.devices); $("boxes").checked = o.boxes; if ($("time")) $("time").value = o.time;
    } else {
      set("views", o.views); $("shading").value = o.shading; $("wire").checked = o.wire;
    }
  }

  const changed = () => { options = readOptions(); vscode.postMessage({ type: "options", options }); };
  document.querySelectorAll("header input[type=checkbox], header select").forEach((e) => e.addEventListener("change", changed));
  if ($("time")) $("time").addEventListener("change", changed);
  $("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  $("image").addEventListener("click", () => $("image").classList.toggle("actual"));

  window.addEventListener("message", (event) => {
    const m = event.data;
    if (m.type === "init") {
      options = m.options; showOptions(options); $("file").textContent = m.file;
    } else if (m.type === "rendering") {
      $("status").textContent = "Rendering…";
    } else if (m.type === "result") {
      $("status").textContent = "";
      $("error").style.display = "none";
      $("image").src = m.image; $("image").style.display = "block";
      $("image").title = m.width + "×" + m.height + (m.renderer ? " · " + m.renderer : "") + " · click to toggle actual size";
      let info = "";
      let lists = list(m.warnings.length + " warning" + (m.warnings.length === 1 ? "" : "s"), m.warnings, "warn");
      if (m.info) {
        const s = m.info.size ? m.info.size.map((n) => +n.toFixed(2)).join(" × ") + " " + (m.info.units || "studs") + " · " : "";
        info = s + m.info.triangles.toLocaleString() + " triangles · " + m.info.vertices.toLocaleString() + " vertices · " + m.info.parts + " parts";
        lists = list(m.info.problems.length + " surface problem" + (m.info.problems.length === 1 ? "" : "s"), m.info.problems, "warn") + list("Model warnings", m.info.warnings, "warn") + lists;
      }
      $("info").textContent = info; $("info").style.display = info ? "block" : "none";
      $("lists").innerHTML = lists;
    } else if (m.type === "error") {
      $("status").textContent = "";
      $("error").style.display = "block";
      $("message").textContent = m.message;
      $("actions").innerHTML = "";
      for (const a of m.actions || []) {
        const b = document.createElement("button");
        b.textContent = a.label;
        b.addEventListener("click", () => vscode.postMessage({ type: "action", id: a.id }));
        $("actions").appendChild(b);
      }
    }
  });
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}
