import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { errorSummary, run, runWithProgress, showError } from "./cli";
import { AssetState, LockedAsset, assetProgressLine, assetState, assetTypeOf, parseAssetDryRun, parseAssetLock } from "./lib";
import { Projects } from "./project";

const assetsDir = "assets";
const lockName = "assets.lock.json";

interface AssetNode {
  rel: string; // path under assets/, forward slashes
  abs: string;
  dir: boolean;
  children?: AssetNode[];
  state?: AssetState;
  lock?: LockedAsset;
}

const stateIcons: Record<AssetState, vscode.ThemeIcon> = {
  uploaded: new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed")),
  changed: new vscode.ThemeIcon("cloud-upload", new vscode.ThemeColor("charts.yellow")),
  new: new vscode.ThemeIcon("cloud-upload", new vscode.ThemeColor("charts.blue")),
  unsupported: new vscode.ThemeIcon("circle-slash", new vscode.ThemeColor("disabledForeground")),
};

const stateLabels: Record<AssetState, string> = {
  uploaded: "Uploaded",
  changed: "Changed since upload",
  new: "Not uploaded yet",
  unsupported: "Not an uploadable type (skipped)",
};

/** The Assets view (assets/ with upload state from assets.lock.json) and the upload button. */
export class AssetManager implements vscode.Disposable, vscode.TreeDataProvider<AssetNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: vscode.TreeView<AssetNode>;
  private readonly item = vscode.window.createStatusBarItem("chainlink.assets", vscode.StatusBarAlignment.Left, 99);
  private readonly disposables: vscode.Disposable[] = [];
  private root: AssetNode[] = [];
  private pending = 0;
  private hashCache = new Map<string, { mtime: number; size: number; hash: string }>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private uploading = false;

  constructor(private readonly projects: Projects) {
    this.view = vscode.window.createTreeView("chainlink.assets", { treeDataProvider: this, showCollapseAll: true });
    this.item.name = "ChainLink Upload Assets";
    this.item.command = "chainlink.assets.upload";
    const watcher = vscode.workspace.createFileSystemWatcher(`**/{${assetsDir}/**,${lockName}}`);
    const soon = () => this.scheduleRefresh();
    this.disposables.push(
      this.view,
      this.item,
      watcher,
      watcher.onDidCreate(soon),
      watcher.onDidChange(soon),
      watcher.onDidDelete(soon),
      projects.onDidChange(soon),
      this.changed,
    );
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), 200);
  }

  async refresh(): Promise<void> {
    const project = this.projects.current;
    this.root = [];
    this.pending = 0;
    if (project) {
      const dir = path.join(project.root, assetsDir);
      let lock: Record<string, LockedAsset> = {};
      try {
        lock = parseAssetLock(await fs.promises.readFile(path.join(project.root, lockName), "utf8"));
      } catch {
        // No lock file yet: everything is new.
      }
      if (fs.existsSync(dir)) {
        this.root = await this.scan(dir, "", lock);
      }
    }
    this.view.badge = this.pending > 0 ? { value: this.pending, tooltip: `${this.pending} asset(s) to upload` } : undefined;
    this.renderStatusBar();
    this.changed.fire();
  }

  private async scan(dir: string, prefix: string, lock: Record<string, LockedAsset>): Promise<AssetNode[]> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const nodes: AssetNode[] = [];
    for (const e of entries) {
      if (e.name.startsWith(".")) {
        continue;
      }
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        const children = await this.scan(abs, rel, lock);
        nodes.push({ rel, abs, dir: true, children });
      } else if (e.isFile()) {
        let state: AssetState = "unsupported";
        if (assetTypeOf(rel)) {
          state = assetState(rel, await this.hash(abs), lock);
          if (state === "new" || state === "changed") {
            this.pending++;
          }
        }
        nodes.push({ rel, abs, dir: false, state, lock: lock[rel] });
      }
    }
    return nodes.sort((a, b) => (a.dir === b.dir ? a.rel.localeCompare(b.rel) : a.dir ? -1 : 1));
  }

  private async hash(abs: string): Promise<string> {
    const st = await fs.promises.stat(abs);
    const cached = this.hashCache.get(abs);
    if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) {
      return cached.hash;
    }
    const hash = crypto.createHash("sha256").update(await fs.promises.readFile(abs)).digest("hex");
    this.hashCache.set(abs, { mtime: st.mtimeMs, size: st.size, hash });
    return hash;
  }

  private renderStatusBar(): void {
    const project = this.projects.current;
    if (!project || !fs.existsSync(path.join(project.root, assetsDir))) {
      this.item.hide();
      return;
    }
    if (this.uploading) {
      this.item.text = "$(loading~spin) Uploading";
      this.item.tooltip = "Uploading assets to Roblox…";
    } else if (this.pending > 0) {
      this.item.text = `$(cloud-upload) ${this.pending}`;
      this.item.tooltip = `Upload ${this.pending} new or changed asset(s) in assets/ to Roblox`;
    } else {
      this.item.text = "$(cloud-upload)";
      this.item.tooltip = "Assets are up to date. Click to upload new or changed files in assets/";
    }
    this.item.show();
  }

  // ---------- tree ----------

  getTreeItem(node: AssetNode): vscode.TreeItem {
    const name = node.rel.split("/").at(-1)!;
    if (node.dir) {
      const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = vscode.ThemeIcon.Folder;
      item.resourceUri = vscode.Uri.file(node.abs);
      item.contextValue = "asset-dir";
      const pending = countPending(node);
      item.description = pending > 0 ? `${pending} to upload` : undefined;
      return item;
    }
    const state = node.state ?? "unsupported";
    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    item.iconPath = stateIcons[state];
    item.resourceUri = vscode.Uri.file(node.abs);
    item.contextValue = state === "unsupported" ? "asset-unsupported" : `asset-file-${node.lock ? "uploaded" : "new"}`;
    item.description = state === "uploaded" ? node.lock?.id : state === "unsupported" ? "skipped" : stateLabels[state].toLowerCase();
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**assets/${node.rel}**\n\n${stateLabels[state]}`);
    if (state !== "unsupported") {
      md.appendMarkdown(` · ${assetTypeOf(node.rel)}`);
      md.appendCodeblock(`asset "${node.rel}"`, "luau");
    }
    if (node.lock) {
      md.appendMarkdown(`\n\n\`rbxassetid://${node.lock.id}\``);
    }
    item.tooltip = md;
    item.command = { command: "vscode.open", title: "Open", arguments: [vscode.Uri.file(node.abs)] };
    return item;
  }

  getChildren(node?: AssetNode): AssetNode[] {
    return node ? (node.children ?? []) : this.root;
  }

  // ---------- commands ----------

  async copyId(node?: AssetNode): Promise<void> {
    if (node?.lock) {
      await vscode.env.clipboard.writeText(`rbxassetid://${node.lock.id}`);
      void vscode.window.setStatusBarMessage(`Copied rbxassetid://${node.lock.id}`, 3000);
    }
  }

  async copyReference(node?: AssetNode): Promise<void> {
    if (node && !node.dir) {
      const ref = `asset "${node.rel}"`;
      await vscode.env.clipboard.writeText(ref);
      void vscode.window.setStatusBarMessage(`Copied ${ref}`, 3000);
    }
  }

  reveal(node?: AssetNode): void {
    if (node) {
      void vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(node.abs));
    }
  }

  /**
   * Uploads new and changed assets. Uploading creates permanent Roblox assets, so it first
   * runs `chainlink assets --dry-run` and asks for confirmation with the list of files.
   */
  async upload(): Promise<void> {
    const project = await this.projects.require();
    if (!project || this.uploading) {
      return;
    }
    if (!fs.existsSync(path.join(project.root, assetsDir))) {
      void vscode.window.showInformationMessage(`No ${assetsDir}/ folder in ${project.name}. Put images, audio, models and videos there to upload them.`);
      return;
    }
    const roblox = this.projects.chain?.roblox ?? {};
    if (!roblox.userId && !roblox.groupId) {
      const pick = await vscode.window.showWarningMessage(
        "chain.toml needs [Roblox] UserId or GroupId to say who owns uploaded assets.",
        "Open chain.toml",
      );
      if (pick) {
        await vscode.commands.executeCommand("chainlink.openChainToml");
      }
      return;
    }

    let dry;
    try {
      dry = await run(["assets", "--dry-run"], { cwd: project.root });
    } catch (err) {
      await showError(String(err instanceof Error ? err.message : err));
      return;
    }
    if (dry.code !== 0) {
      await showError(`chainlink assets --dry-run failed: ${errorSummary(dry)}`);
      return;
    }
    const plan = parseAssetDryRun(dry.stdout + "\n" + dry.stderr);
    if (plan.upload.length === 0 && plan.forget.length === 0) {
      void vscode.window.showInformationMessage(`Assets are up to date${plan.summary ? ` (${plan.summary})` : ""}.`);
      return;
    }
    const owner = roblox.groupId ? `group ${roblox.groupId}` : `user ${roblox.userId}`;
    const lines = [
      ...plan.upload.slice(0, 15).map((l) => `↑ ${l}`),
      ...(plan.upload.length > 15 ? [`…and ${plan.upload.length - 15} more`] : []),
      ...plan.forget.map((l) => `✕ ${l} (removed, dropped from the lock file)`),
    ];
    const label = plan.upload.length > 0 ? `Upload ${plan.upload.length}` : "Update Lock File";
    const go = await vscode.window.showWarningMessage(
      plan.upload.length > 0 ? `Upload ${plan.upload.length} asset(s) to Roblox as ${owner}?` : "Update assets.lock.json?",
      {
        modal: true,
        detail: `${lines.join("\n")}\n\nUploads create permanent assets on Roblox and go through moderation.`,
      },
      label,
    );
    if (go !== label) {
      return;
    }

    this.uploading = true;
    this.renderStatusBar();
    let done = 0;
    const total = plan.upload.length;
    let keyProblem = false;
    try {
      const ok = await runWithProgress("ChainLink: Uploading assets", ["assets"], project.root, (line, report) => {
        if (/api key|login-cloud|\b401\b|\b403\b|unauthori[sz]ed|forbidden|insufficient scope/i.test(line)) {
          keyProblem = true;
        }
        const msg = assetProgressLine(line);
        if (msg) {
          if (msg.startsWith("Uploaded")) {
            done++;
          }
          report(total > 0 ? `(${done}/${total}) ${msg}` : msg);
        }
      });
      if (ok) {
        void vscode.window.showInformationMessage(`Uploaded ${total} asset(s). IDs are in ${lockName}; reference them with asset "path".`);
      } else if (keyProblem) {
        const pick = await vscode.window.showWarningMessage(
          "The upload needs an Open Cloud API key with Assets read and write permission.",
          "Set API Key",
        );
        if (pick) {
          await vscode.commands.executeCommand("chainlink.loginCloud");
        }
      }
    } finally {
      this.uploading = false;
      await this.refresh();
    }
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

function countPending(node: AssetNode): number {
  if (!node.dir) {
    return node.state === "new" || node.state === "changed" ? 1 : 0;
  }
  return (node.children ?? []).reduce((n, c) => n + countPending(c), 0);
}

/** Saves an Open Cloud API key with `chainlink login-cloud`, passing it on stdin (not argv). */
export async function loginCloud(cwd: string): Promise<void> {
  const key = await vscode.window.showInputBox({
    title: "Roblox Open Cloud API Key",
    prompt: "Saved to ~/.chainlink/auth.toml. It needs Assets read + write (and Places write to publish places).",
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : "Enter a key"),
  });
  if (!key) {
    return;
  }
  try {
    const res = await run(["login-cloud"], { cwd, stdin: key.trim() + "\n" });
    if (res.code === 0) {
      void vscode.window.showInformationMessage("Saved the Open Cloud API key.");
    } else {
      await showError(`chainlink login-cloud failed: ${errorSummary(res)}`);
    }
  } catch (err) {
    await showError(String(err instanceof Error ? err.message : err));
  }
}
