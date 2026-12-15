import * as path from "path";
import * as vscode from "vscode";
import { BladeNotFoundError, bladeInstalled, runBlade } from "./blade";
import { output } from "./cli";
import { BladeCheckGroup, BladeFinding, bladeCheckGroupOf, bladeCheckGroups, parseBladeCheck, splitBladeCommand, stripAnsi } from "./lib";
import { Project, Projects } from "./project";

/**
 * Runs `blade check -json` over a project (blade ui on its stories, blade world on its prefabs and
 * builders, blade animate on its clips, blade texture and blade vfx on their specs) and shows
 * what it finds in the Problems panel. Once a project has been checked, saving a file blade
 * checks runs that check again.
 */
export class BladeChecker implements vscode.Disposable, vscode.CodeActionProvider {
  private readonly collection = vscode.languages.createDiagnosticCollection("blade");
  /** The findings of each project's last checks, by root. */
  private readonly findings = new Map<string, BladeFinding[]>();
  /** Files with diagnostics, per project root, so a new run can clear the old ones. */
  private readonly published = new Map<string, Set<string>>();
  /** Checks asked for while one runs, per project root: they run when it's done. */
  private readonly pending = new Map<string, Set<BladeCheckGroup>>();
  private readonly running = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly projects: Projects) {
    this.disposables.push(
      this.collection,
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc.uri)),
      vscode.languages.registerCodeActionsProvider({ scheme: "file" }, this, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
      vscode.commands.registerCommand("chainlink.blade.check", () => this.checkCommand()),
      vscode.commands.registerCommand("chainlink.blade.runFix", (root: string, command: string, check: string) => this.runFix(root, command, check)),
    );
  }

  private async checkCommand(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const project = (editor && this.projects.forUri(editor.document.uri)) ?? (await this.projects.require());
    if (!project) {
      return;
    }
    if (!bladeInstalled()) {
      const pick = await vscode.window.showErrorMessage(
        `blade isn't installed. Add blade to chain.toml's [Tools] and install the project's tools, or set "chainlink.blade.path".`,
        "Add Tool…",
        "Set blade Path…",
      );
      if (pick === "Add Tool…") {
        await vscode.commands.executeCommand("chainlink.addTool");
      } else if (pick === "Set blade Path…") {
        await vscode.commands.executeCommand("workbench.action.openSettings", "chainlink.blade.path");
      }
      return;
    }
    await vscode.workspace.saveAll(false);
    await this.check(project, [...bladeCheckGroups], false);
  }

  /** Checks a file's kind again on save, in projects checked before. */
  private onSave(uri: vscode.Uri): void {
    const project = this.projects.forUri(uri);
    if (!project || !this.findings.has(project.root)) {
      return;
    }
    const group = bladeCheckGroupOf(path.relative(project.root, uri.fsPath));
    if (!group) {
      return;
    }
    const groups = this.pending.get(project.root) ?? new Set();
    groups.add(group);
    this.pending.set(project.root, groups);
    // Saving several files at once (Save All) should run one check.
    clearTimeout(this.timers.get(project.root));
    this.timers.set(
      project.root,
      setTimeout(() => {
        this.timers.delete(project.root);
        void this.drain(project, true);
      }, 500),
    );
  }

  /** Runs the checks of groups over a project, now or after the one running. */
  async check(project: Project, groups: BladeCheckGroup[], quiet: boolean): Promise<void> {
    const set = this.pending.get(project.root) ?? new Set();
    groups.forEach((g) => set.add(g));
    this.pending.set(project.root, set);
    await this.drain(project, quiet);
  }

  private async drain(project: Project, quiet: boolean): Promise<void> {
    if (this.running.has(project.root)) {
      return; // the run in flight picks the rest up when it's done
    }
    this.running.add(project.root);
    try {
      for (let groups = this.take(project.root); groups.length > 0; groups = this.take(project.root)) {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Window, title: `$(sync~spin) blade check${groups.length < bladeCheckGroups.length ? ` (${groups.join(", ")})` : ""}` },
          () => this.run(project, groups, quiet),
        );
      }
    } finally {
      this.running.delete(project.root);
    }
  }

  private take(root: string): BladeCheckGroup[] {
    const set = this.pending.get(root);
    this.pending.delete(root);
    return bladeCheckGroups.filter((g) => set?.has(g));
  }

  private async run(project: Project, groups: BladeCheckGroup[], quiet: boolean): Promise<void> {
    const args = ["check", "-json", ...(groups.length < bladeCheckGroups.length ? ["-only", groups.join(",")] : [])];
    let res;
    try {
      res = await runBlade(args, project.root);
    } catch (err) {
      const message = err instanceof BladeNotFoundError ? `${err.message} Install blade or set "chainlink.blade.path".` : `blade check failed to start: ${err}`;
      output.appendLine(message);
      if (!quiet) {
        void vscode.window.showErrorMessage(message);
      }
      return;
    }
    let result;
    try {
      result = parseBladeCheck(res.stdout, res.stderr);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/found nothing to check/.test(message)) {
        // Nothing of these kinds is left: their findings are gone too.
        this.publish(project, groups, []);
        if (!quiet) {
          void vscode.window.showInformationMessage(`blade check: ${message}`);
        }
        return;
      }
      output.appendLine(`blade check failed in ${project.name}: ${message}`);
      const log = stripAnsi(res.stderr).trim();
      if (log) {
        output.appendLine(log);
      }
      if (!quiet) {
        void vscode.window.showErrorMessage(`blade check failed in ${project.name}: ${message}`, "Show Output").then((p) => p && output.show(true));
      }
      return;
    }
    this.publish(project, groups, result.findings);
    for (const f of result.findings.filter((f) => f.level === "skipped")) {
      output.appendLine(`[blade check ${project.name}] ${f.files.join(", ")}: ${f.message}`);
    }
    if (!quiet) {
      const counts = ["error", "stale", "warning"]
        .filter((l) => result.counts[l])
        .map((l) => `${result.counts[l]} ${l === "stale" ? "stale" : l + (result.counts[l] === 1 ? "" : "s")}`);
      const summary = `blade check: ${counts.length > 0 ? counts.join(", ") : "nothing wrong"}`;
      if (result.ok && counts.length === 0) {
        void vscode.window.setStatusBarMessage(`$(check-all) ${summary}`, 5000);
      } else {
        // Not awaited: the run is over, and saves shouldn't wait for the message to close.
        void vscode.window.showWarningMessage(summary, "Show Problems").then((show) => show && vscode.commands.executeCommand("workbench.actions.view.problems"));
      }
    }
  }

  /** Replaces a project's findings of groups with found, and shows them all. */
  private publish(project: Project, groups: BladeCheckGroup[], found: BladeFinding[]): void {
    const kept = (this.findings.get(project.root) ?? []).filter((f) => !(groups as string[]).includes(f.check));
    const all = [...kept, ...found];
    this.findings.set(project.root, all);
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const f of all) {
      for (const file of f.files) {
        const uri = vscode.Uri.file(path.isAbsolute(file) ? file : path.join(project.root, ...file.split("/")));
        const list = byFile.get(uri.toString()) ?? [];
        list.push(toDiagnostic(uri, f));
        byFile.set(uri.toString(), list);
      }
    }
    const previous = this.published.get(project.root) ?? new Set<string>();
    for (const [key, list] of byFile) {
      this.collection.set(vscode.Uri.parse(key), list);
    }
    for (const key of previous) {
      if (!byFile.has(key)) {
        this.collection.delete(vscode.Uri.parse(key));
      }
    }
    this.published.set(project.root, new Set(byFile.keys()));
  }

  /** A quick fix for a stale file: run the blade command that makes it again. */
  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const project = this.projects.forUri(doc.uri);
    const findings = project && this.findings.get(project.root);
    if (!project || !findings) {
      return [];
    }
    const actions: vscode.CodeAction[] = [];
    for (const d of context.diagnostics) {
      if (!d.source?.startsWith("blade") || !d.message.startsWith(stalePrefix)) {
        continue;
      }
      const f = findings.find((f) => f.level === "stale" && f.command && d.message.startsWith(stalePrefix + f.message));
      if (!f) {
        continue;
      }
      const action = new vscode.CodeAction(`Run ${f.command}`, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [d];
      action.isPreferred = true;
      action.command = { command: "chainlink.blade.runFix", title: action.title, arguments: [project.root, f.command, f.check] };
      actions.push(action);
    }
    return actions;
  }

  /** Runs a blade command blade check gave (build, bake, variant), then checks its kind again. */
  private async runFix(root: string, command: string, check: string): Promise<void> {
    const args = splitBladeCommand(command);
    if (args[0] !== "blade" || args.length < 2) {
      return;
    }
    const project = this.projects.all.find((p) => p.root === root);
    output.appendLine(`> ${command}  (${root})`);
    const res = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: command }, () => runBlade(args.slice(1), root));
    const log = stripAnsi(res.stdout + res.stderr).trim();
    if (res.code !== 0) {
      void vscode.window.showErrorMessage(`${command} failed${log ? `: ${log.split(/\r?\n/).pop()}` : ""}`, "Show Output").then((p) => p && output.show(true));
      return;
    }
    if (log) {
      output.appendLine(log);
    }
    const group = (bladeCheckGroups as readonly string[]).includes(check) ? (check as BladeCheckGroup) : undefined;
    if (project) {
      await this.check(project, group ? [group] : [...bladeCheckGroups], true);
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) {
      clearTimeout(t);
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

const stalePrefix = "Stale: ";

function toDiagnostic(uri: vscode.Uri, f: BladeFinding): vscode.Diagnostic {
  // blade check says which file, not where in it: mark its first line.
  const doc = vscode.workspace.textDocuments.find((t) => t.uri.toString() === uri.toString());
  const range = doc && doc.lineCount > 0 ? doc.lineAt(0).range : new vscode.Range(0, 0, 0, 0);
  const severity =
    f.level === "error" || f.level === "stale"
      ? vscode.DiagnosticSeverity.Error
      : f.level === "warning"
        ? vscode.DiagnosticSeverity.Warning
        : vscode.DiagnosticSeverity.Information;
  const where = f.devices.length > 0 ? ` (on ${f.devices.join(", ")})` : "";
  const prefix = f.level === "stale" ? stalePrefix : f.level === "skipped" ? "Skipped: " : "";
  const d = new vscode.Diagnostic(range, prefix + f.message + where, severity);
  d.source = `blade ${f.check}`.trim();
  d.code = f.kind ?? f.level;
  return d;
}
