import * as cp from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { AssetManager, loginCloud } from "./assets";
import { BladePreviews } from "./blade";
import { BladeChecker } from "./bladeCheck";
import { Checker } from "./check";
import { registerCompletions } from "./completion";
import { output, reportMissing, runWithProgress, spawnLong } from "./cli";
import { DependencyManager } from "./deps";
import { installCommand, offerInstall, onDidInstallChainlink, registerInstaller, updateCliContext } from "./installer";
import { Projects } from "./project";
import { ServeManager } from "./serve";
import { CliUpdater } from "./updater";

let dashboard: cp.ChildProcess | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const projects = new Projects(context.workspaceState);
  const checker = new Checker(projects);
  const serve = new ServeManager(projects);
  const deps = new DependencyManager(projects);
  const assets = new AssetManager(projects);
  const updater = new CliUpdater(context.globalState, serve);
  const blade = new BladePreviews(context, projects);
  const bladeChecker = new BladeChecker(projects);
  context.subscriptions.push(output, projects, checker, serve, deps, assets, blade, bladeChecker, registerCompletions(projects), registerInstaller());

  const command = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  command("chainlink.check", async () => {
    const editor = vscode.window.activeTextEditor;
    const project = (editor && projects.forUri(editor.document.uri)) ?? (await projects.require());
    if (project) {
      await vscode.workspace.saveAll(false);
      await checker.check(project);
    }
  });

  command("chainlink.installCli", () => installCommand());
  command("chainlink.checkCliUpdate", () => updater.check(true));
  context.subscriptions.push(
    onDidInstallChainlink(() => checker.recheckAll()),
    // A PATH or chainlink.path change can make the CLI appear or disappear.
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("chainlink.path") && updateCliContext()),
  );

  command("chainlink.serve.start", () => serve.start());
  command("chainlink.serve.stop", () => serve.stop());
  command("chainlink.serve.restart", () => serve.restart());
  command("chainlink.serve.toggle", () => serve.toggle());
  command("chainlink.serve.showOutput", () => serve.showOutput());

  command("chainlink.install", () => deps.install());
  command("chainlink.addPackage", () => deps.addPackage());
  command("chainlink.addTool", () => deps.addTool());
  command("chainlink.dependency.update", (item) => deps.update(item));
  command("chainlink.dependency.changeVersion", (item) => deps.changeVersion(item));
  command("chainlink.dependency.remove", (item) => deps.remove(item));
  command("chainlink.dependency.openHomepage", (item) => deps.openHomepage(item));
  command("chainlink.dependencies.refresh", () => deps.refresh());
  command("chainlink.dependencies.updateAll", () => deps.updateAll());

  command("chainlink.assets.upload", () => assets.upload());
  command("chainlink.assets.refresh", () => assets.refresh());
  command("chainlink.assets.copyId", (node) => assets.copyId(node));
  command("chainlink.assets.copyReference", (node) => assets.copyReference(node));
  command("chainlink.assets.reveal", (node) => assets.reveal(node));
  command("chainlink.loginCloud", async () => {
    const project = projects.current ?? projects.all[0];
    const cwd = project?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    await loginCloud(cwd);
  });

  command("chainlink.selectProject", () => projects.pick());
  command("chainlink.openChainToml", async () => {
    const project = await projects.require();
    if (project) {
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(project.root, "chain.toml")));
    }
  });

  command("chainlink.init", async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    let folder = folders[0];
    if (folders.length > 1) {
      folder = (await vscode.window.showWorkspaceFolderPick({ placeHolder: "Folder to initialize as a ChainLink project" })) as vscode.WorkspaceFolder;
    }
    if (!folder) {
      void vscode.window.showInformationMessage("Open a folder first, then initialize it as a ChainLink project.");
      return;
    }
    if (await runWithProgress("ChainLink: Initializing project", ["init"], folder.uri.fsPath)) {
      await projects.scan();
      void vscode.window.showInformationMessage(`Initialized a ChainLink project in ${folder.name}.`);
    }
  });

  command("chainlink.openDashboard", async () => {
    const project = await projects.require();
    if (!project) {
      return;
    }
    if (dashboard && dashboard.exitCode === null) {
      dashboard.kill();
    }
    // `chainlink ui` serves the dashboard and opens the browser itself; it runs until stopped.
    output.appendLine(`> chainlink ui  (${project.root})`);
    dashboard = spawnLong(["ui"], project.root);
    dashboard.stdout?.on("data", (c: Buffer) => output.append(c.toString()));
    dashboard.stderr?.on("data", (c: Buffer) => output.append(c.toString()));
    dashboard.on("error", (err: NodeJS.ErrnoException) => {
      output.appendLine(`chainlink ui: ${err.message}`);
      if (err.code === "ENOENT") {
        void reportMissing(`Could not run ChainLink to open the dashboard. Install ChainLink or set "chainlink.path".`);
      }
    });
  });
  context.subscriptions.push({ dispose: () => dashboard?.kill() });

  await projects.scan();
  if (!updateCliContext() && projects.all.length > 0) {
    // Offer once up front; the startup check would otherwise report the same thing as an error.
    void offerInstall();
    void deps.lookupLatest(false);
    void assets.refresh();
    return;
  }
  checker.checkAllOnStartup();
  serve.autoStart();
  void deps.lookupLatest(false);
  void assets.refresh();
  if (projects.all.length > 0) {
    void updater.checkOnStartup();
  }
}

export function deactivate(): void {
  dashboard?.kill();
}
