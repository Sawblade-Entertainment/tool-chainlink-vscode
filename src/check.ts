import * as path from "path";
import * as vscode from "vscode";
import { ChainlinkNotFoundError, errorSummary, output, reportMissing, run } from "./cli";
import { CheckDiagnostic, diagnosticCodeUrl, groupByFile, parseCheckOutput } from "./lib";
import { Project, Projects } from "./project";

const luauExt = /\.(luau|lua)$/i;
const configFiles = new Set(["chain.toml", "selene.toml", "chainlink.json", ".luaurc"]);

/**
 * Runs `chainlink check --json` for a project and publishes the results as diagnostics.
 * The check reads files from disk, so it runs on save rather than on every keystroke.
 */
export class Checker implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection("chainlink");
  /** Files with diagnostics, per project root, so a new run can clear the old ones. */
  private readonly published = new Map<string, Set<string>>();
  private readonly running = new Map<string, vscode.CancellationTokenSource>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [];
  private warnedMissing = false;

  constructor(private readonly projects: Projects) {
    this.disposables.push(
      this.collection,
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("chainlink.check.enabled") && !this.enabled) {
          this.clearAll();
        }
      }),
    );
  }

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration("chainlink").get("check.enabled", true);
  }

  /** Checks every project again (after ChainLink is installed). */
  recheckAll(): void {
    if (this.enabled) {
      for (const p of this.projects.all) {
        void this.check(p, { quiet: true });
      }
    }
  }

  /** Checks every project when the workspace opens. */
  checkAllOnStartup(): void {
    const cfg = vscode.workspace.getConfiguration("chainlink");
    if (this.enabled && cfg.get("check.onStartup", true)) {
      for (const p of this.projects.all) {
        void this.check(p, { quiet: true });
      }
    }
  }

  private onSave(doc: vscode.TextDocument): void {
    const cfg = vscode.workspace.getConfiguration("chainlink");
    if (!this.enabled || !cfg.get("check.onSave", true)) {
      return;
    }
    const base = path.basename(doc.uri.fsPath);
    if (!luauExt.test(base) && !configFiles.has(base)) {
      return;
    }
    const project = this.projects.forUri(doc.uri);
    if (!project) {
      return;
    }
    // Saving several files at once (Save All) should run one check.
    clearTimeout(this.timers.get(project.root));
    this.timers.set(
      project.root,
      setTimeout(() => {
        this.timers.delete(project.root);
        void this.check(project, { quiet: true });
      }, 300),
    );
  }

  /** Runs a full project check (types flow across files, so a single file is not enough). */
  async check(project: Project, opts: { quiet?: boolean } = {}): Promise<void> {
    this.running.get(project.root)?.cancel();
    const cts = new vscode.CancellationTokenSource();
    this.running.set(project.root, cts);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "$(sync~spin) chainlink check" },
        () => this.runCheck(project, cts.token, !!opts.quiet),
      );
    } finally {
      if (this.running.get(project.root) === cts) {
        this.running.delete(project.root);
      }
      cts.dispose();
    }
  }

  private async runCheck(project: Project, token: vscode.CancellationToken, quiet: boolean): Promise<void> {
    let res;
    try {
      res = await run(["check", "--json"], { cwd: project.root, token });
    } catch (err) {
      if (err instanceof ChainlinkNotFoundError) {
        if (!this.warnedMissing || !quiet) {
          this.warnedMissing = true;
          void reportMissing(err.message);
        }
      } else {
        output.appendLine(`chainlink check failed to start: ${err}`);
      }
      return;
    }
    if (token.isCancellationRequested) {
      return;
    }
    if (res.stderr.trim()) {
      // "Downloading ..." and tool warnings go to stderr.
      output.appendLine(`[check ${project.name}] ${res.stderr.trim()}`);
    }
    let result;
    try {
      result = parseCheckOutput(res.stdout);
    } catch {
      const message = `chainlink check failed in ${project.name}: ${errorSummary(res)}`;
      output.appendLine(message);
      if (!quiet) {
        void vscode.window.showErrorMessage(message, "Show Output").then((p) => p && output.show(true));
      }
      return;
    }
    for (const reason of result.skipped ?? []) {
      output.appendLine(`[check ${project.name}] skipped: ${reason}`);
    }
    this.publish(project, result.diagnostics);
    if (!quiet) {
      const summary = `chainlink check: ${result.files} file(s), ${result.errors} error(s), ${result.warnings} warning(s)`;
      void vscode.window.setStatusBarMessage(`$(check-all) ${summary}`, 5000);
    }
  }

  private publish(project: Project, diags: CheckDiagnostic[]): void {
    const previous = this.published.get(project.root) ?? new Set<string>();
    const next = new Set<string>();
    for (const [file, list] of groupByFile(diags)) {
      const uri = vscode.Uri.file(path.join(project.root, ...file.split("/")));
      next.add(uri.toString());
      this.collection.set(uri, list.map((d) => toDiagnostic(uri, d)));
    }
    for (const key of previous) {
      if (!next.has(key)) {
        this.collection.delete(vscode.Uri.parse(key));
      }
    }
    this.published.set(project.root, next);
  }

  private clearAll(): void {
    this.collection.clear();
    this.published.clear();
  }

  dispose(): void {
    for (const t of this.timers.values()) {
      clearTimeout(t);
    }
    for (const cts of this.running.values()) {
      cts.cancel();
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

function toDiagnostic(uri: vscode.Uri, d: CheckDiagnostic): vscode.Diagnostic {
  const line = Math.max(0, d.line - 1);
  const col = Math.max(0, d.column - 1);
  let range = new vscode.Range(line, col, line, col + 1);
  // Underline the whole word when the file is open.
  const doc = vscode.workspace.textDocuments.find((t) => t.uri.toString() === uri.toString());
  if (doc && line < doc.lineCount) {
    const word = doc.getWordRangeAtPosition(new vscode.Position(line, col));
    range = word ?? doc.lineAt(line).range.with(new vscode.Position(line, Math.min(col, doc.lineAt(line).text.length)));
  }
  const severity = d.severity === "error" ? vscode.DiagnosticSeverity.Error : d.severity === "warning" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
  const diag = new vscode.Diagnostic(range, d.message, severity);
  diag.source = d.source ? `chainlink (${d.source})` : "chainlink";
  const url = diagnosticCodeUrl(d);
  if (d.code) {
    diag.code = url ? { value: d.code, target: vscode.Uri.parse(url) } : d.code;
  }
  if (/unused|LocalUnused|FunctionUnused|ImportUnused/i.test(d.code)) {
    diag.tags = [vscode.DiagnosticTag.Unnecessary];
  } else if (/deprecated/i.test(d.code)) {
    diag.tags = [vscode.DiagnosticTag.Deprecated];
  }
  return diag;
}
