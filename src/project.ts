import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { output } from "./cli";
import { ChainToml, parseChainToml } from "./lib";

/** A folder with a chain.toml. */
export interface Project {
  root: string;
  name: string;
}

/**
 * Tracks the ChainLink projects in the workspace and which one the views, status bar
 * and commands act on (the one holding the active editor, else the last picked one).
 */
export class Projects implements vscode.Disposable {
  private projects: Project[] = [];
  private currentRoot: string | undefined;
  private config: ChainToml | undefined;
  private configError: string | undefined;
  private disposables: vscode.Disposable[] = [];

  private readonly changed = new vscode.EventEmitter<void>();
  /** Fires when the current project or its chain.toml changes. */
  readonly onDidChange = this.changed.event;

  constructor(private readonly state: vscode.Memento) {
    const watcher = vscode.workspace.createFileSystemWatcher("**/chain.toml");
    const rescan = () => void this.scan();
    const reload = (uri: vscode.Uri) => {
      if (this.currentRoot && path.dirname(uri.fsPath) === this.currentRoot) {
        this.loadConfig();
        this.changed.fire();
      }
    };
    this.disposables.push(
      watcher,
      watcher.onDidCreate(rescan),
      watcher.onDidDelete(rescan),
      watcher.onDidChange(reload),
      vscode.workspace.onDidChangeWorkspaceFolders(rescan),
      vscode.window.onDidChangeActiveTextEditor((e) => {
        const p = e && this.forUri(e.document.uri);
        if (p && p.root !== this.currentRoot) {
          this.select(p);
        }
      }),
      this.changed,
    );
  }

  async scan(): Promise<void> {
    const found = await vscode.workspace.findFiles("**/chain.toml", "{**/node_modules/**,**/.git/**}", 50);
    const roots = [...new Set(found.map((u) => path.dirname(u.fsPath)))].sort();
    this.projects = roots.map((root) => ({ root, name: path.basename(root) }));
    const remembered = this.state.get<string>("chainlink.project");
    const active = vscode.window.activeTextEditor && this.forUri(vscode.window.activeTextEditor.document.uri);
    const next =
      (this.currentRoot && this.projects.find((p) => p.root === this.currentRoot)) ||
      active ||
      this.projects.find((p) => p.root === remembered) ||
      this.projects[0];
    this.currentRoot = next?.root;
    this.loadConfig();
    void vscode.commands.executeCommand("setContext", "chainlink.hasProject", !!next);
    this.changed.fire();
  }

  get all(): readonly Project[] {
    return this.projects;
  }

  get current(): Project | undefined {
    return this.projects.find((p) => p.root === this.currentRoot);
  }

  /** The parsed chain.toml of the current project (undefined when unreadable). */
  get chain(): ChainToml | undefined {
    return this.config;
  }

  get chainError(): string | undefined {
    return this.configError;
  }

  /** The project whose folder contains uri (the deepest one). */
  forUri(uri: vscode.Uri): Project | undefined {
    if (uri.scheme !== "file") {
      return undefined;
    }
    const file = uri.fsPath;
    let best: Project | undefined;
    for (const p of this.projects) {
      if ((file === p.root || file.startsWith(p.root + path.sep)) && (!best || p.root.length > best.root.length)) {
        best = p;
      }
    }
    return best;
  }

  select(p: Project): void {
    this.currentRoot = p.root;
    void this.state.update("chainlink.project", p.root);
    this.loadConfig();
    this.changed.fire();
  }

  /** The current project, asking the user to pick when there are several and none is active. */
  async require(): Promise<Project | undefined> {
    if (this.current) {
      return this.current;
    }
    if (this.projects.length === 0) {
      const pick = await vscode.window.showWarningMessage("No chain.toml in this workspace.", "Initialize Project");
      if (pick) {
        await vscode.commands.executeCommand("chainlink.init");
      }
      return undefined;
    }
    return this.pick();
  }

  async pick(): Promise<Project | undefined> {
    if (this.projects.length === 0) {
      void vscode.window.showInformationMessage("No ChainLink projects (chain.toml) in this workspace.");
      return undefined;
    }
    const items = this.projects.map((p) => ({
      label: p.name,
      description: vscode.workspace.asRelativePath(p.root),
      picked: p.root === this.currentRoot,
      project: p,
    }));
    const choice = await vscode.window.showQuickPick(items, { placeHolder: "ChainLink project" });
    if (choice) {
      this.select(choice.project);
    }
    return choice?.project;
  }

  /** Re-reads chain.toml now (after a command changed it), without waiting for the watcher. */
  reload(): void {
    this.loadConfig();
    this.changed.fire();
  }

  private loadConfig(): void {
    this.config = undefined;
    this.configError = undefined;
    if (!this.currentRoot) {
      return;
    }
    try {
      this.config = parseChainToml(fs.readFileSync(path.join(this.currentRoot, "chain.toml"), "utf8"));
    } catch (err) {
      this.configError = err instanceof Error ? err.message : String(err);
      output.appendLine(`Could not read chain.toml: ${this.configError}`);
    }
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
