import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { output } from "./cli";
import {
  BladeModelOptions,
  BladeOrbit,
  BladeModelSummary,
  BladePreviewKind,
  BladeUiOptions,
  bladeAnimationFps,
  bladeAnimationLengths,
  bladeAnimationPlan,
  bladeDevices,
  bladeKindOf,
  bladeModelArgs,
  bladeHomeOrbit,
  bladeShadings,
  bladeUiArgs,
  bladeUiFrameArgs,
  dedupeTimedWarnings,
  findOnPath,
  isStoryFile,
  parseChainToml,
  parseRoots,
  resolveUsePath,
  StoryUse,
  storiesByModule,
  usedModulePaths,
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
    child.on("close", (code, signal) => {
      // Renders run on every drag step and their warnings show in the preview: log failures only,
      // not runs that were stopped because a newer render replaced them.
      if (code !== 0 && !signal) {
        output.appendLine(`> blade ${args.join(" ")}`);
        const text = stripAnsi(stderr).trim();
        if (text) {
          output.appendLine(text);
        }
      }
      resolve({ code, stdout, stderr });
    });
    child.stdin?.end();
  });
}

const defaultUi: BladeUiOptions = { devices: [], boxes: false, time: "", length: 2 };
const defaultModel: BladeModelOptions = { views: [], shading: "lit", wire: false, size: 512 };
/** Pixels across the frames drawn while dragging. blade's time is mostly startup, so this mainly saves on copying. */
const draftSize = 320;
/** blade runs at once while rendering an animation's frames: each draws on one core. */
const frameWorkers = Math.max(1, Math.min(os.cpus().length - 1, 6));

/** Runs work on items, at most limit at a time; stops starting new ones after one throws. */
async function eachLimited<T>(items: T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (failed === undefined && next < items.length) {
      const i = next++;
      try {
        await work(items[i], i);
      } catch (err) {
        failed ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== undefined) {
    throw failed;
  }
}

/**
 * Previews GUIs (.rbxmx files and Vide stories) with `blade ui render` and models (.fbx) with
 * `blade model render`, when blade is in the project's [Tools] or installed.
 */
export class BladePreviews implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly panels = new Map<string, Preview>();
  private readonly stories: StoryIndex;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly projects: Projects,
  ) {
    this.stories = new StoryIndex(projects);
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
      this.stories,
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

  /**
   * Opens a preview of uri (or the active editor's file) beside it. A Luau module that isn't a
   * story is previewed through a story that uses it.
   */
  async preview(uri?: vscode.Uri): Promise<void> {
    const target = uri instanceof vscode.Uri ? uri : activeUri();
    const column = target && vscode.window.activeTextEditor?.document.uri.toString() === target.toString() ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;
    if (target && /\.luau?$/i.test(target.fsPath) && !isStoryFile(target.fsPath)) {
      const story = await this.pickStory(target);
      if (story) {
        await this.open(story, "ui", column);
      }
      return;
    }
    const kind = target && bladeKindOf(target.fsPath);
    if (!target || !kind) {
      void vscode.window.showInformationMessage("blade previews .rbxmx GUIs, Vide stories (*.story.luau) and the modules they use, and .fbx models. Open one first.");
      return;
    }
    await this.open(target, kind, column);
  }

  /** The story to preview a module in: the only one that uses it, or the one picked from a list. */
  private async pickStory(module: vscode.Uri): Promise<vscode.Uri | undefined> {
    const name = path.basename(module.fsPath);
    const uses = await this.stories.storiesFor(module.fsPath);
    if (uses.length === 0) {
      void vscode.window.showInformationMessage(
        `blade can't draw ${name} on its own, and no story uses it. A story (Name.story.luau) returns function(target) and builds the GUI: add one that uses ${name.replace(/\.luau?$/i, "")}.`,
      );
      return undefined;
    }
    if (uses.length === 1) {
      return vscode.Uri.file(uses[0].story);
    }
    const key = "chainlink.blade.moduleStories";
    const remembered = this.context.workspaceState.get<Record<string, string>>(key) ?? {};
    const last = uses.findIndex((u) => u.story === remembered[module.fsPath]);
    const ordered = last > 0 ? [uses[last], ...uses.slice(0, last), ...uses.slice(last + 1)] : uses;
    const strip = (f: string) => path.basename(f).replace(/\.luau?$/i, "");
    const picked = await vscode.window.showQuickPick(
      ordered.map((u) => ({
        label: path.basename(u.story),
        description: vscode.workspace.asRelativePath(path.dirname(u.story)),
        detail: u.via.length > 0 ? `via ${u.via.map(strip).join(" → ")}` : `uses ${strip(module.fsPath)} directly`,
        story: u.story,
      })),
      { title: `Preview ${name}`, placeHolder: `${uses.length} stories draw ${name}: pick one to preview`, matchOnDescription: true },
    );
    if (!picked) {
      return undefined;
    }
    void this.context.workspaceState.update(key, { ...remembered, [module.fsPath]: picked.story });
    return vscode.Uri.file(picked.story);
  }

  private async open(target: vscode.Uri, kind: BladePreviewKind, column: vscode.ViewColumn): Promise<void> {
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

/**
 * Which stories draw each Luau module in the workspace's projects, following `use "…"` from every
 * `*.story.luau`. Kept in the `chainlink.bladeStoryModules` context key, which shows the preview
 * button on those modules.
 */
class StoryIndex implements vscode.Disposable {
  private byModule = new Map<string, StoryUse[]>();
  private building: Promise<void> | undefined;
  private stale = true;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly projects: Projects) {
    const watcher = vscode.workspace.createFileSystemWatcher("**/{*.luau,*.lua,chainlink.json}");
    const changed = () => this.schedule();
    this.disposables.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed), projects.onDidChange(changed));
    this.schedule();
  }

  /** The stories that draw file, best first. */
  async storiesFor(file: string): Promise<StoryUse[]> {
    await this.ensure();
    return this.byModule.get(file) ?? [];
  }

  private schedule(): void {
    this.stale = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.ensure(), 500);
  }

  private ensure(): Promise<void> {
    if (!this.building && this.stale) {
      this.stale = false;
      clearTimeout(this.timer);
      this.building = this.build()
        .catch((err) => output.appendLine(`blade stories: ${err instanceof Error ? err.message : err}`))
        .finally(() => {
          this.building = undefined;
          if (this.stale) {
            this.schedule();
          }
        });
    }
    return this.building ?? Promise.resolve();
  }

  private async build(): Promise<void> {
    const byModule = new Map<string, StoryUse[]>();
    for (const project of this.projects.all) {
      const found = await vscode.workspace.findFiles(
        new vscode.RelativePattern(project.root, "**/*.story.{luau,lua}"),
        "**/{node_modules,Packages,packages,.git}/**",
        1000,
      );
      if (found.length === 0) {
        continue;
      }
      let json: string | undefined;
      try {
        json = fs.readFileSync(path.join(project.root, "chainlink.json"), "utf8");
      } catch {
        json = undefined;
      }
      const roots = parseRoots(json);
      const cache = new Map<string, string[]>();
      const deps = (file: string): string[] => {
        let list = cache.get(file);
        if (!list) {
          let source = "";
          try {
            source = fs.readFileSync(file, "utf8");
          } catch {
            // Deleted meanwhile: it uses nothing.
          }
          list = usedModulePaths(source).flatMap((spec) => resolveUsePath(spec, file, project.root, roots, isFile) ?? []);
          cache.set(file, list);
        }
        return list;
      };
      for (const [module, uses] of storiesByModule(found.map((u) => u.fsPath).sort(), deps)) {
        byModule.set(module, uses);
      }
    }
    this.byModule = byModule;
    void vscode.commands.executeCommand("setContext", "chainlink.bladeStoryModules", [...byModule.keys()]);
  }

  dispose(): void {
    clearTimeout(this.timer);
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
  | { type: "orbit"; orbit: BladeOrbit | null; draft: boolean } // null: back to the start
  | { type: "play"; on: boolean } // a story's animation, or back to the still
  | { type: "action"; id: "install" | "addTool" | "settings" | "output" | "openDefault" };

/** One preview: a webview showing blade's render of a file, redrawn when the file changes. */
class Preview implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private options: BladeUiOptions | BladeModelOptions;
  private readonly children = new Set<cp.ChildProcess>();
  /** Play the story's animation: render its frames instead of a still. */
  private playing = false;
  /** Counts renders, so the frames of one that was overtaken are dropped. */
  private generation = 0;
  private renderingFrames = false;
  private running = false;
  private again = false;
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly out: string;
  /** The camera models are drawn from; dragging turns it. */
  private orbit: BladeOrbit = { ...bladeHomeOrbit };
  /** Render small, fast frames: the mouse is still dragging. */
  private draft = false;
  /** `blade model info` doesn't depend on the camera: run it again only when the file changes. */
  private summary: BladeModelSummary | undefined;
  private summaryStale = true;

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
        this.playing = false;
        this.post({ type: "init", options: this.options, file: vscode.workspace.asRelativePath(this.uri) });
        this.refresh();
        break;
      case "refresh":
        this.refresh();
        break;
      case "play":
        this.playing = m.on && this.kind === "ui" && isStoryFile(this.uri.fsPath);
        this.refresh();
        break;
      case "options":
        this.options = m.options;
        void this.state.update(`chainlink.blade.${this.kind}`, m.options);
        this.refresh();
        break;
      case "orbit":
        // Frames while dragging coalesce: a render in flight is followed by one of the latest camera.
        this.orbit = m.orbit ?? { ...bladeHomeOrbit };
        this.draft = m.draft;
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
    this.summaryStale = true;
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
      // Frames take seconds to render: stop them rather than finish frames nobody will see.
      if (this.renderingFrames) {
        this.stop();
      }
      return;
    }
    void this.render();
  }

  private async render(): Promise<void> {
    this.running = true;
    this.again = false;
    this.post({ type: "rendering", draft: this.draft });
    try {
      await this.renderOnce();
    } finally {
      this.running = false;
      if (this.again && !this.disposed) {
        void this.render();
      }
    }
  }

  /** Kills the blade runs in flight; their results are dropped. */
  private stop(): void {
    this.generation++;
    for (const c of this.children) {
      c.kill();
    }
  }

  private track = (c: cp.ChildProcess): void => {
    this.children.add(c);
    c.on("close", () => this.children.delete(c));
  };

  private async renderOnce(): Promise<void> {
    if (!bladeInstalled()) {
      this.showMissing();
      return;
    }
    if (this.playing) {
      this.renderingFrames = true;
      try {
        await this.renderFrames();
      } finally {
        this.renderingFrames = false;
      }
      return;
    }
    const gen = ++this.generation;
    const cwd = this.projectRoot();
    const input = this.uri.fsPath;
    fs.mkdirSync(path.dirname(this.out), { recursive: true });
    const track = this.track;
    const orbit = this.kind === "model" ? this.orbit : undefined;
    const draft = this.draft;
    const args =
      this.kind === "ui"
        ? bladeUiArgs(input, this.out, this.options as BladeUiOptions)
        : bladeModelArgs(input, this.out, this.options as BladeModelOptions, { orbit, size: draft ? draftSize : undefined });
    const needInfo = this.kind === "model" && (this.summaryStale || !this.summary);
    this.summaryStale = false;
    try {
      const [res, info] = await Promise.all([
        runBlade(args, cwd, track),
        needInfo ? runBlade(["model", "info", input, "-json"], cwd, () => undefined) : Promise.resolve(undefined),
      ]);
      if (this.disposed || gen !== this.generation) {
        return;
      }
      const render = parseBladeRender(res.stdout, res.stderr);
      const image = fs.readFileSync(render.output).toString("base64");
      fs.rm(render.output, { force: true }, () => undefined);
      if (info) {
        try {
          this.summary = parseBladeModelInfo(info.stdout, info.stderr);
        } catch (err) {
          this.summary = undefined;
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
        info: this.summary,
        draft,
      });
    } catch (err) {
      if (!this.disposed && gen === this.generation) {
        this.showError(err);
      }
    }
  }

  private showError(err: unknown): void {
    if (err instanceof BladeNotFoundError) {
      this.showMissing();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    // Not fatal: the last image stays, and the error shows in the error count.
    this.post({ type: "error", message, fatal: false, actions: [{ id: "output", label: "Show Output" }] });
  }

  /**
   * Renders the frames of the story's animation, from when it mounts to the chosen length, in
   * runs of blade spread over the cores. Each run's frames go to the webview as they finish, and
   * the webview plays them once all are in.
   */
  private async renderFrames(): Promise<void> {
    const gen = ++this.generation;
    const options = this.options as BladeUiOptions;
    const length = (bladeAnimationLengths as readonly number[]).includes(options.length) ? options.length : defaultUi.length;
    const plan = bladeAnimationPlan(options.devices, length, { workers: frameWorkers });
    const cwd = this.projectRoot();
    const input = this.uri.fsPath;
    const base = this.out.replace(/\.png$/, "");
    fs.mkdirSync(path.dirname(this.out), { recursive: true });
    this.post({
      type: "frames",
      gen,
      length,
      fps: bladeAnimationFps,
      times: plan.times,
      devices: [...new Set(plan.tasks.map((t) => t.device))],
      total: plan.tasks.reduce((n, t) => n + t.times.length, 0),
    });
    const warnings: string[][] = [];
    const started = Date.now();
    try {
      await eachLimited(plan.tasks, frameWorkers, async (task, i) => {
        if (gen !== this.generation || this.disposed) {
          return;
        }
        const out = `${base}-${i}.png`;
        const res = await runBlade(bladeUiFrameArgs(input, out, options, task), cwd, this.track);
        if (gen !== this.generation || this.disposed) {
          fs.rm(out, { force: true }, () => undefined);
          return;
        }
        const render = parseBladeRender(res.stdout, res.stderr);
        const image = fs.readFileSync(render.output).toString("base64");
        fs.rm(render.output, { force: true }, () => undefined);
        if (render.panels.length !== task.times.length) {
          throw new Error(`blade drew ${render.panels.length} frames of ${task.times.length}`);
        }
        warnings[i] = render.warnings;
        this.post({
          type: "chunk",
          gen,
          device: task.device,
          start: plan.times.indexOf(task.times[0]),
          image: `data:image/png;base64,${image}`,
          rects: render.panels.map((p) => p.rect),
        });
      });
    } catch (err) {
      if (!this.disposed && gen === this.generation) {
        this.stop(); // the other runs' frames would leave gaps
        this.showError(err);
      }
      return;
    }
    if (this.disposed || gen !== this.generation) {
      return;
    }
    // Earliest first, so each warning is said with the first time it happens.
    const timed = warnings.flat().map((w, i) => ({ w, i, at: Number(/^at (\d+(?:\.\d+)?)s: /.exec(w)?.[1] ?? -1) }));
    timed.sort((a, b) => a.at - b.at || a.i - b.i);
    this.post({ type: "framesDone", gen, warnings: dedupeTimedWarnings(timed.map((t) => t.w)), seconds: (Date.now() - started) / 1000 });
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
      fatal: true,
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
    this.stop();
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

export function previewHtml(_webview: vscode.Webview, kind: BladePreviewKind, story: boolean): string {
  const nonce = crypto.randomBytes(16).toString("base64");
  const csp = `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
  const icon = {
    warning: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.13 1.5a1 1 0 0 1 1.74 0l6.5 11.5A1 1 0 0 1 14.5 14.5h-13a1 1 0 0 1-.87-1.5l6.5-11.5ZM8 5a.75.75 0 0 0-.75.75v3.5a.75.75 0 0 0 1.5 0v-3.5A.75.75 0 0 0 8 5Zm0 7.25a.9.9 0 1 0 0-1.8.9.9 0 0 0 0 1.8Z"/></svg>`,
    error: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1a7 7 0 1 1 0 14A7 7 0 0 1 8 1Zm2.47 3.47L8 6.94 5.53 4.47 4.47 5.53 6.94 8l-2.47 2.47 1.06 1.06L8 9.06l2.47 2.47 1.06-1.06L9.06 8l2.47-2.47-1.06-1.06Z"/></svg>`,
    refresh: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.45 5.17A6 6 0 1 0 14 8h-1.5a4.5 4.5 0 1 1-.9-2.7L9.5 5.3V6.8h5V1.8H13v3.37Z"/></svg>`,
    play: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11a.5.5 0 0 0 .76.43l9-5.5a.5.5 0 0 0 0-.86l-9-5.5A.5.5 0 0 0 4 2.5Z"/></svg>`,
    pause: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2h3v12H4V2Zm5 0h3v12H9V2Z"/></svg>`,
    reset: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1h4.5v1.5h-3v3H1V1Zm9.5 0H15v4.5h-1.5v-3h-3V1ZM1 10.5h1.5v3h3V15H1v-4.5Zm12.5 0H15V15h-4.5v-1.5h3v-3ZM8 5.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z"/></svg>`,
  };
  const toggle = (id: string, label: string, title: string) => `<button class="toggle" id="${id}" aria-pressed="false" title="${title}">${label}</button>`;
  const controls =
    kind === "ui"
      ? `<div class="segmented" role="group" aria-label="Devices" title="Screens to draw on">
           ${bladeDevices.map((d) => `<button class="toggle" data-device="${d}" aria-pressed="false">${d[0].toUpperCase() + d.slice(1)}</button>`).join("")}
         </div>
         ${toggle("boxes", "Outlines", "Outline every element and label it with its name")}
         ${
           story
             ? `<label class="field" title="Seconds after the story mounts; several (0, 0.1, 0.2) make a filmstrip">Time <input type="text" id="time" placeholder="settled" spellcheck="false"></label>
         <span class="sep"></span>
         <button class="toggle with-icon" id="play" aria-pressed="false" title="Play the story's animation from when it mounts">${icon.play}<span>Play</span></button>
         <select id="length" title="Seconds of animation to play">${bladeAnimationLengths.map((n) => `<option value="${n}">${n}s</option>`).join("")}</select>`
             : ""
         }`
      : `<label class="field">Shading <select id="shading">${bladeShadings.map((s) => `<option value="${s}">${s[0].toUpperCase() + s.slice(1)}</option>`).join("")}</select></label>
         ${toggle("wire", "Wireframe", "Draw polygon edges")}
         <button class="icon" id="reset" title="Reset the camera (or double-click the model)">${icon.reset}</button>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  :root { --bar: 36px; --foot: 24px; --radius: 4px; --muted: var(--vscode-descriptionForeground); --border: var(--vscode-panel-border, rgba(128,128,128,.25)); }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; padding: 0; display: flex; flex-direction: column; overflow: hidden;
    color: var(--vscode-foreground); background: var(--vscode-editor-background);
    font-family: var(--vscode-font-family); font-size: var(--vscode-font-size, 13px); }
  svg { width: 16px; height: 16px; fill: currentColor; flex: none; }
  button { font: inherit; color: inherit; background: none; border: 1px solid transparent; border-radius: var(--radius); cursor: pointer; }
  button:focus-visible, select:focus-visible, input:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }

  /* Toolbar */
  header { flex: none; height: var(--bar); display: flex; align-items: center; gap: 8px; padding: 0 8px 0 12px; border-bottom: 1px solid var(--border); position: relative; }
  .file { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .file b { color: var(--vscode-foreground); font-weight: 600; }
  .controls { flex: none; display: flex; align-items: center; gap: 6px; }
  .sep { width: 1px; height: 18px; background: var(--border); margin: 0 2px; }
  .toggle { height: 24px; padding: 0 8px; border-color: var(--vscode-checkbox-border, var(--border)); }
  .toggle:hover, .icon:hover, .count:not(:disabled):hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.15)); }
  .toggle[aria-pressed="true"] { background: var(--vscode-inputOption-activeBackground, rgba(0,127,212,.3)); border-color: var(--vscode-inputOption-activeBorder, #007acc); color: var(--vscode-inputOption-activeForeground, inherit); }
  .segmented { display: flex; }
  .segmented .toggle { border-radius: 0; margin-left: -1px; }
  .segmented .toggle:first-child { border-radius: var(--radius) 0 0 var(--radius); margin-left: 0; }
  .segmented .toggle:last-child { border-radius: 0 var(--radius) var(--radius) 0; }
  .segmented .toggle[aria-pressed="true"] { position: relative; z-index: 1; }
  .field { display: flex; align-items: center; gap: 6px; color: var(--muted); }
  select, input[type=text] { height: 24px; font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--border)); border-radius: 2px; padding: 0 4px; }
  input[type=text] { width: 9ch; }
  .with-icon { display: inline-flex; align-items: center; gap: 4px; padding-left: 6px; }
  .with-icon svg { width: 12px; height: 12px; }
  .icon { width: 26px; height: 24px; display: inline-flex; align-items: center; justify-content: center; padding: 0; }
  .count { height: 24px; display: inline-flex; align-items: center; gap: 4px; padding: 0 6px; font-variant-numeric: tabular-nums; }
  .count:disabled { opacity: .45; cursor: default; }
  #warnings:not(:disabled) { color: var(--vscode-editorWarning-foreground, #cca700); }
  #errors:not(:disabled) { color: var(--vscode-editorError-foreground, #f14c4c); }
  .count[aria-expanded="true"] { background: var(--vscode-toolbar-activeBackground, rgba(128,128,128,.25)); }

  /* Progress line under the toolbar */
  #progress { position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; overflow: hidden; visibility: hidden; }
  #progress.on { visibility: visible; }
  #progress::after { content: ""; position: absolute; top: 0; width: 30%; height: 100%; background: var(--vscode-progressBar-background, #0e70c0); animation: slide 1s linear infinite; }
  @keyframes slide { from { left: -30%; } to { left: 100%; } }

  /* Popup listing warnings or errors */
  #popup { position: absolute; z-index: 10; top: calc(var(--bar) - 2px); right: 8px; width: min(520px, calc(100vw - 16px)); max-height: 60vh; overflow: auto;
    background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); color: var(--vscode-editorWidget-foreground, inherit);
    border: 1px solid var(--vscode-editorWidget-border, var(--border)); border-radius: var(--radius);
    box-shadow: 0 4px 16px var(--vscode-widget-shadow, rgba(0,0,0,.35)); padding: 4px 0; }
  #popup[hidden] { display: none; }
  #popup h4 { margin: 0; padding: 6px 12px 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; }
  #popup ul { list-style: none; margin: 0; padding: 0; }
  #popup li { display: flex; gap: 8px; padding: 6px 12px; line-height: 1.4; user-select: text; }
  #popup li + li { border-top: 1px solid var(--border); }
  #popup li svg { margin-top: 2px; }
  #popup li b { font-weight: 600; }
  #popup li.warning svg { color: var(--vscode-editorWarning-foreground, #cca700); }
  #popup li.error svg { color: var(--vscode-editorError-foreground, #f14c4c); }
  #popup .actions { display: flex; gap: 8px; padding: 6px 12px 4px; }

  /* Stage */
  main { flex: 1 1 auto; min-height: 0; position: relative; display: flex; align-items: center; justify-content: center; overflow: auto; padding: 12px; }
  #image { display: none; max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 2px; transition: opacity .15s; }
  #image.stale { opacity: .45; }
  #image.actual { max-width: none; max-height: none; }
  main.actual { align-items: flex-start; justify-content: flex-start; }
  .ui #image { cursor: zoom-in; }
  .ui #image.actual { cursor: zoom-out; }
  .model #image { cursor: grab; touch-action: none; user-select: none; -webkit-user-drag: none; width: 100%; height: 100%; }
  .model #image.dragging { cursor: grabbing; }
  #hint { position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); padding: 3px 10px; border-radius: 10px; pointer-events: none;
    background: rgba(0,0,0,.72); color: #fff; font-size: 11px; opacity: 0; transition: opacity .3s; white-space: nowrap; }
  #hint.on { opacity: 1; }
  #message { display: none; max-width: 420px; text-align: center; line-height: 1.5; }
  #message .actions { display: flex; gap: 8px; justify-content: center; margin-top: 12px; flex-wrap: wrap; }
  .primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); padding: 4px 12px; }
  .primary:hover { background: var(--vscode-button-hoverBackground); }
  .secondary { background: var(--vscode-button-secondaryBackground, rgba(128,128,128,.2)); color: var(--vscode-button-secondaryForeground, inherit); padding: 4px 12px; }
  .secondary:hover { background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,.3)); }

  /* An animation's frames, and the controls that play them */
  #player { display: none; position: absolute; inset: 0; width: 100%; height: 100%; cursor: pointer; }
  body.playing #player { display: block; }
  body.playing #image { display: none !important; }
  #transport { display: none; flex: 1 1 auto; min-width: 0; align-items: center; gap: 8px; }
  body.playing #transport { display: flex; }
  body.playing #stats { display: none; }
  #transport .icon { width: 20px; height: 20px; color: var(--vscode-foreground); }
  #transport svg { width: 12px; height: 12px; }
  #scrub { flex: 1 1 auto; min-width: 60px; height: 14px; margin: 0; accent-color: var(--vscode-progressBar-background, #0e70c0); }
  #clock { font-variant-numeric: tabular-nums; min-width: 9ch; text-align: right; }

  /* Footer */
  footer { flex: none; height: var(--foot); display: flex; align-items: center; gap: 12px; padding: 0 12px; border-top: 1px solid var(--border);
    color: var(--muted); font-size: 11px; white-space: nowrap; overflow: hidden; }
  footer #stats { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; }

  /* Narrow panels: drop the file name first */
  @media (max-width: 620px) { .file { display: none; } header { justify-content: flex-end; } }
</style>
</head>
<body class="${kind}">
<header>
  <div class="file" id="file"></div>
  <div class="controls">
    ${controls}
    <span class="sep"></span>
    <button class="count" id="warnings" disabled aria-expanded="false" title="Warnings">${icon.warning}<span>0</span></button>
    <button class="count" id="errors" disabled aria-expanded="false" title="Errors">${icon.error}<span>0</span></button>
    <button class="icon" id="refresh" title="Render again">${icon.refresh}</button>
  </div>
  <div id="progress"></div>
  <div id="popup" hidden role="dialog"></div>
</header>
<main id="stage">
  <img id="image" alt="blade render">
  <canvas id="player" aria-label="The story's animation"></canvas>
  <div id="message"><div id="messageText"></div><div class="actions" id="messageActions"></div></div>
  <div id="hint"></div>
</main>
<footer>
  <span id="stats"></span>
  <div id="transport"><button class="icon" id="pause" title="Pause (Space)">${icon.pause}</button><input type="range" id="scrub" min="0" max="0" value="0" step="1" aria-label="Frame"><span id="clock"></span></div>
  <span id="meta"></span>
</footer>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const kind = ${JSON.stringify(kind)};
  const icons = ${JSON.stringify({ warning: icon.warning, error: icon.error, play: icon.play, pause: icon.pause })};
  const home = ${JSON.stringify(bladeHomeOrbit)};
  const defaultDevices = ["desktop", "tablet", "phone"];
  const $ = (id) => document.getElementById(id);
  const img = $("image");
  let options;
  let hasImage = false;
  let problems = { warning: [], error: [], actions: [] };

  // ---- Options ----
  function readOptions() {
    if (kind === "ui") {
      const devices = [...document.querySelectorAll("[data-device]")].filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.dataset.device);
      return { devices, boxes: pressed($("boxes")), time: $("time") ? $("time").value.trim() : "", length: $("length") ? Number($("length").value) : options.length };
    }
    return { ...options, shading: $("shading").value, wire: pressed($("wire")) };
  }
  function showOptions(o) {
    if (kind === "ui") {
      const on = o.devices.length ? o.devices : defaultDevices;
      document.querySelectorAll("[data-device]").forEach((b) => press(b, on.includes(b.dataset.device)));
      press($("boxes"), o.boxes);
      if ($("time")) $("time").value = o.time;
      if ($("length")) $("length").value = String(o.length);
    } else {
      $("shading").value = o.shading;
      press($("wire"), o.wire);
    }
  }
  const pressed = (b) => b.getAttribute("aria-pressed") === "true";
  const press = (b, on) => b.setAttribute("aria-pressed", on ? "true" : "false");
  const changed = () => { options = readOptions(); vscode.postMessage({ type: "options", options }); };

  document.querySelectorAll("button.toggle:not(#play)").forEach((b) => b.addEventListener("click", () => {
    // Keep at least one device.
    if (b.dataset.device && pressed(b) && document.querySelectorAll('[data-device][aria-pressed="true"]').length === 1) return;
    press(b, !pressed(b));
    changed();
  }));
  if ($("shading")) $("shading").addEventListener("change", changed);
  if ($("time")) $("time").addEventListener("change", changed);
  if ($("length")) $("length").addEventListener("change", changed);
  $("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));

  // ---- Warning and error counts, and their popup ----
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  let open = null;
  function setCounts() {
    for (const k of ["warning", "error"]) {
      const b = $(k + "s");
      const n = problems[k].length;
      b.querySelector("span").textContent = n;
      b.disabled = n === 0;
      b.title = n === 0 ? "No " + k + "s" : n + " " + k + (n === 1 ? "" : "s") + " — click to show";
    }
    if (open && problems[open].length === 0) closePopup();
    else if (open) fillPopup(open);
  }
  // Bold what an item is about: "Part: …" (models) or a GUI path such as Screen/Shop/Buy.
  function emphasize(t) {
    const m = /^([^\\s:]+:)(\\s[\\s\\S]*)$/.exec(t) || /^(\\S+\\/\\S+)(\\s[\\s\\S]*)$/.exec(t);
    return m ? "<b>" + esc(m[1]) + "</b>" + esc(m[2]) : esc(t);
  }
  function fillPopup(k) {
    const items = problems[k];
    const actions = k === "error" ? problems.actions : [];
    $("popup").innerHTML = '<h4>' + items.length + " " + k + (items.length === 1 ? "" : "s") + '</h4><ul>' +
      items.map((t) => '<li class="' + k + '">' + icons[k] + '<span>' + emphasize(t) + '</span></li>').join("") + '</ul>' +
      (actions.length ? '<div class="actions">' + actions.map((a) => '<button class="secondary" data-action="' + esc(a.id) + '">' + esc(a.label) + '</button>').join("") + '</div>' : "");
  }
  function openPopup(k) {
    if (open === k) return closePopup();
    open = k;
    fillPopup(k);
    $("popup").hidden = false;
    $("warnings").setAttribute("aria-expanded", k === "warning");
    $("errors").setAttribute("aria-expanded", k === "error");
  }
  function closePopup() {
    open = null;
    $("popup").hidden = true;
    $("warnings").setAttribute("aria-expanded", "false");
    $("errors").setAttribute("aria-expanded", "false");
  }
  $("warnings").addEventListener("click", (e) => { e.stopPropagation(); openPopup("warning"); });
  $("errors").addEventListener("click", (e) => { e.stopPropagation(); openPopup("error"); });
  $("popup").addEventListener("click", (e) => {
    e.stopPropagation();
    const a = e.target.closest("[data-action]");
    if (a) vscode.postMessage({ type: "action", id: a.dataset.action });
  });
  document.addEventListener("click", () => open && closePopup());
  document.addEventListener("keydown", (e) => e.key === "Escape" && open && closePopup());

  // ---- A message in place of the image (blade missing, or nothing rendered yet) ----
  function showMessage(text, actions) {
    img.style.display = "none";
    $("message").style.display = "block";
    $("messageText").textContent = text;
    $("messageActions").innerHTML = (actions || []).map((a, i) => '<button class="' + (i ? "secondary" : "primary") + '" data-action="' + esc(a.id) + '">' + esc(a.label) + '</button>').join("");
  }
  $("messageActions").addEventListener("click", (e) => {
    const a = e.target.closest("[data-action]");
    if (a) vscode.postMessage({ type: "action", id: a.dataset.action });
  });

  // ---- Messages from the extension ----
  window.addEventListener("message", (event) => {
    const m = event.data;
    if (m.type === "init") {
      options = m.options;
      showOptions(options);
      const slash = m.file.lastIndexOf("/");
      $("file").innerHTML = esc(m.file.slice(0, slash + 1)) + "<b>" + esc(m.file.slice(slash + 1)) + "</b>";
      $("file").title = m.file;
    } else if (m.type === "rendering") {
      $("progress").classList.toggle("on", !m.draft);
    } else if (m.type === "result") {
      $("progress").classList.remove("on");
      $("message").style.display = "none";
      img.src = m.image;
      img.style.display = "block";
      img.classList.remove("stale");
      hasImage = true;
      if (player) return; // a still that finished as the animation started: keep the frames' counts
      const info = m.info;
      problems = {
        warning: [...(info ? info.warnings : []), ...m.warnings],
        error: info ? info.problems : [],
        actions: [],
      };
      setCounts();
      if (info) {
        const size = info.size ? info.size.map((n) => +n.toFixed(2)).join(" × ") + " " + (info.units || "studs") + "  ·  " : "";
        $("stats").textContent = size + info.triangles.toLocaleString() + " triangles  ·  " + info.vertices.toLocaleString() + " vertices  ·  " + info.parts + " parts";
      } else {
        $("stats").textContent = kind === "ui" ? "Click the image to switch between fit and actual size" : "";
      }
      $("meta").textContent = (m.renderer ? m.renderer + "  ·  " : "") + m.width + " × " + m.height;
    } else if (m.type === "frames") {
      startFrames(m);
    } else if (m.type === "chunk") {
      addFrames(m);
    } else if (m.type === "framesDone") {
      framesDone(m);
    } else if (m.type === "error") {
      $("progress").classList.remove("on");
      if (m.fatal || (!hasImage && !(player && player.loaded > 0))) {
        problems = { warning: [], error: [], actions: [] };
        setCounts();
        showMessage(m.message, m.actions);
        $("stats").textContent = "";
        $("meta").textContent = "";
        hasImage = false;
        return;
      }
      // Keep the last image, faded, and count the error.
      img.classList.add("stale");
      problems = { ...problems, error: [m.message, ...problems.error], actions: m.actions || [] };
      setCounts();
    }
  });

  // ---- GUIs: click to switch between fit and actual size ----
  if (kind === "ui") {
    img.addEventListener("click", () => {
      img.classList.toggle("actual");
      $("stage").classList.toggle("actual", img.classList.contains("actual"));
    });
  }

  // ---- Stories: play the animation ----
  // blade renders the frames in runs; each run's image holds several frames, whose rects say where.
  // A new render (the file was saved, an option changed) keeps showing the last one's frames until
  // its own arrive.
  let player = null;
  let playing = false;
  let clock = 0; // seconds into the animation
  let last = 0;
  const hold = 0.6; // seconds the last frame stays before it loops
  const canvas = $("player");
  const ctx = canvas.getContext("2d");

  function setPlayMode(on) {
    press($("play"), on);
    $("play").title = on ? "Back to the still preview" : "Play the story's animation from when it mounts";
    document.body.classList.toggle("playing", on);
    if ($("time")) $("time").disabled = on;
    if (!on) {
      player = null;
      pause();
      if (hasImage) $("message").style.display = "none";
    }
    vscode.postMessage({ type: "play", on });
  }
  if ($("play")) $("play").addEventListener("click", () => setPlayMode(!pressed($("play"))));

  function startFrames(m) {
    const prev = player;
    const frames = {};
    for (const d of m.devices) frames[d] = new Array(m.times.length);
    player = { gen: m.gen, times: m.times, fps: m.fps, length: m.length, devices: m.devices, frames, prev, loaded: 0, total: m.total, done: false };
    $("progress").classList.add("on");
    $("scrub").max = String(m.times.length - 1);
    if (!prev) {
      clock = 0;
      pause();
    }
    showProgress();
    draw();
  }
  function addFrames(m) {
    if (!player || m.gen !== player.gen) return;
    const p = player;
    const image = new Image();
    image.onload = () => {
      if (player !== p) return;
      m.rects.forEach((rect, j) => { p.frames[m.device][m.start + j] = { image, rect }; });
      p.loaded += m.rects.length;
      if (p.loaded === p.total) p.prev = null; // nothing of the last render is shown any more
      $("message").style.display = "none";
      showProgress();
      draw();
    };
    image.src = m.image;
  }
  function framesDone(m) {
    if (!player || m.gen !== player.gen) return;
    player.done = true;
    player.seconds = m.seconds;
    $("progress").classList.remove("on");
    img.classList.remove("stale");
    problems = { warning: m.warnings, error: [], actions: [] };
    setCounts();
    showProgress();
    if (!playing) play();
  }
  function showProgress() {
    if (!player) return;
    $("meta").textContent = player.done
      ? player.times.length + " frames at " + player.fps + " fps  ·  rendered in " + player.seconds.toFixed(1) + "s"
      : "Rendering frames: " + player.loaded + " of " + player.total;
  }

  const frameAt = (t) => player ? Math.max(0, Math.min(player.times.length - 1, Math.floor(t * player.fps + 1e-6))) : 0;
  // The frame of device d at index i: this render's, else the last render's while this one comes in.
  function frame(d, i) {
    const f = player.frames[d] && player.frames[d][i];
    if (f) return f;
    const prev = player.prev;
    return prev && prev.frames[d] ? prev.frames[d][Math.min(i, prev.times.length - 1)] : undefined;
  }

  function play() {
    if (!player) return;
    if (clock >= player.length + hold - 1e-6) clock = 0;
    playing = true;
    $("pause").innerHTML = icons.pause;
    $("pause").title = "Pause (Space)";
    last = performance.now();
    requestAnimationFrame(tick);
  }
  function pause() {
    playing = false;
    $("pause").innerHTML = icons.play;
    $("pause").title = "Play (Space)";
  }
  function tick(now) {
    if (!playing || !player) return;
    // rAF's time can be a little before play() read the clock; a hidden tab doesn't skip ahead.
    clock += Math.max(0, Math.min(0.1, (now - last) / 1000));
    last = now;
    if (clock >= player.length + hold) clock = 0;
    draw();
    requestAnimationFrame(tick);
  }
  function seek(i) {
    if (!player) return;
    pause();
    clock = Math.max(0, Math.min(player.times.length - 1, i)) / player.fps;
    draw();
  }
  $("pause").addEventListener("click", () => (playing ? pause() : play()));
  $("scrub").addEventListener("input", () => seek(Number($("scrub").value)));
  canvas.addEventListener("click", () => (playing ? pause() : play()));
  document.addEventListener("keydown", (e) => {
    if (!player || e.target instanceof HTMLInputElement && e.target.type === "text" || e.target instanceof HTMLSelectElement) return;
    if (e.key === " ") { e.preventDefault(); playing ? pause() : play(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); seek(frameAt(clock) - 1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); seek(frameAt(clock) + 1); }
    else if (e.key === "Home") { e.preventDefault(); seek(0); }
    else if (e.key === "End") { e.preventDefault(); seek(player.times.length - 1); }
  });

  // Rows of screens, all the same height, as tall as fits: like blade's own sheets.
  function layout(aspects, W, H, gap, label, maxH) {
    const pack = (h) => {
      const rows = [];
      let row = null;
      aspects.forEach((a, i) => {
        const w = a * h;
        if (!row || row.width + gap + w > W) { row = { items: [], width: -gap }; rows.push(row); }
        row.items.push({ i, w });
        row.width += gap + w;
      });
      return rows;
    };
    let lo = 8, hi = Math.max(8, Math.min(H, maxH));
    for (let k = 0; k < 24; k++) {
      const h = (lo + hi) / 2;
      const rows = pack(h);
      const fits = rows.every((r) => r.width <= W) && rows.length * (h + label) + (rows.length - 1) * gap <= H;
      if (fits) lo = h; else hi = h;
    }
    const h = lo;
    const rows = pack(h);
    const total = rows.length * (h + label) + (rows.length - 1) * gap;
    const out = [];
    rows.forEach((r, k) => {
      let x = (W - r.width) / 2;
      const y = (H - total) / 2 + k * (h + label + gap) + label;
      for (const it of r.items) { out[it.i] = { x, y, w: it.w, h }; x += it.w + gap; }
    });
    return out;
  }

  function draw() {
    if (!player) return;
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const i = frameAt(clock);
    const shown = player.devices.map((d) => frame(d, i) || frame(d, 0));
    const aspects = shown.map((f, k) => f ? f.rect[2] / f.rect[3] : 16 / 9);
    // Up to a little larger than blade drew them: any more only blurs.
    const naturalH = Math.max(...shown.map((f) => (f ? f.rect[3] * 1.5 : 0))) || H;
    const style = getComputedStyle(document.body);
    const pad = 12, label = 18;
    const boxes = layout(aspects, W - pad * 2, H - pad * 2, 12, label, naturalH);
    ctx.font = "11px " + style.fontFamily;
    ctx.textBaseline = "bottom";
    player.devices.forEach((d, k) => {
      const b = boxes[k];
      const x = b.x + pad, y = b.y + pad;
      ctx.fillStyle = style.getPropertyValue("--vscode-descriptionForeground") || "#888";
      ctx.fillText(d[0].toUpperCase() + d.slice(1), x, y - 4);
      const f = frame(d, i);
      if (f) {
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(f.image, f.rect[0], f.rect[1], f.rect[2], f.rect[3], x, y, b.w, b.h);
      } else {
        ctx.strokeStyle = style.getPropertyValue("--vscode-panel-border") || "rgba(128,128,128,.35)";
        ctx.strokeRect(x + 0.5, y + 0.5, b.w - 1, b.h - 1);
      }
    });
    $("scrub").value = String(i);
    $("clock").textContent = player.times[i].toFixed(2) + "s / " + player.length.toFixed(2) + "s";
  }
  new ResizeObserver(() => draw()).observe($("stage"));

  // ---- Models: dragging turns blade's camera, the wheel zooms; each step is a new render ----
  if (kind === "model") {
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
    let orbit = { ...home };
    let drag = null;
    let queued = false;
    let wheelTimer, hintTimer;
    const send = (draft) => vscode.postMessage({ type: "orbit", orbit, draft });
    // At most one camera per animation frame; the extension renders the latest when blade is free.
    const sendSoon = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; send(true); });
    };
    const hint = (text, ms) => {
      $("hint").textContent = text;
      $("hint").classList.add("on");
      clearTimeout(hintTimer);
      hintTimer = setTimeout(() => $("hint").classList.remove("on"), ms);
    };
    const reset = () => { orbit = { ...home }; send(false); };
    img.draggable = false;
    img.addEventListener("load", () => hasImage && !hintTimer && hint("Drag to rotate  ·  scroll to zoom  ·  double-click to reset", 3500), { once: true });
    img.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, from: orbit, moved: false };
      img.setPointerCapture(e.pointerId);
      img.classList.add("dragging");
      e.preventDefault();
    });
    img.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 3) return; // a click, not a drag
      // Like grabbing the model: drag right to see its left side, down to see its top.
      orbit = { yaw: drag.from.yaw - dx * 0.5, pitch: clamp(drag.from.pitch + dy * 0.5, -89, 89), zoom: drag.from.zoom };
      drag.moved = true;
      sendSoon();
    });
    const end = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      img.classList.remove("dragging");
      if (moved) send(false); // full size once the mouse lets go; a click alone draws nothing
    };
    img.addEventListener("pointerup", end);
    img.addEventListener("pointercancel", end);
    img.addEventListener("wheel", (e) => {
      e.preventDefault();
      orbit = { ...orbit, zoom: clamp(orbit.zoom * Math.exp(-e.deltaY * 0.002), 0.2, 20) };
      sendSoon();
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => send(false), 250);
    }, { passive: false });
    img.addEventListener("dblclick", reset);
    $("reset").addEventListener("click", reset);
  }

  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
}
