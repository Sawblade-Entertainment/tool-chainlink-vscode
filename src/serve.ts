import * as cp from "child_process";
import * as vscode from "vscode";
import { ChainlinkNotFoundError, chainlinkPath, reportMissing, run, showError, spawnLong } from "./cli";
import { ServeStatus, parseStatusOutput, stripAnsi, syncState } from "./lib";
import { Project, Projects } from "./project";

type Phase = "stopped" | "starting" | "running" | "stopping";

/**
 * Owns the `chainlink serve` process for the current project and shows its state
 * in a status bar item on the left. Clicking the item starts or stops the server.
 * A serve started elsewhere (a terminal) is detected through `chainlink status`.
 */
export class ServeManager implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem("chainlink.serve", vscode.StatusBarAlignment.Left, 100);
  private readonly log = vscode.window.createOutputChannel("ChainLink Serve");
  private process: cp.ChildProcess | undefined;
  private processRoot: string | undefined;
  private phase: Phase = "stopped";
  private status: ServeStatus | undefined;
  private external = false;
  private stopRequested = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private polling = false;
  private disposed = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly projects: Projects) {
    this.item.name = "ChainLink Sync Server";
    this.item.command = "chainlink.serve.toggle";
    this.disposables.push(
      this.item,
      this.log,
      projects.onDidChange(() => {
        this.render();
        this.schedulePoll(0);
      }),
    );
    this.render();
  }

  /** Whether this window started the running `chainlink serve` (so it can stop and restart it). */
  get ownsServer(): boolean {
    return this.process !== undefined;
  }

  get running(): boolean {
    return this.phase === "running" || this.phase === "starting";
  }

  async toggle(): Promise<void> {
    if (this.process) {
      await this.stop();
    } else if (this.external) {
      const pick = await vscode.window.showInformationMessage(
        "chainlink serve is running outside VS Code (for example in a terminal). Stop it there, then start it from here.",
        "Show Status",
      );
      if (pick) {
        this.showStatusDetails();
      }
    } else {
      await this.start();
    }
  }

  async start(): Promise<void> {
    if (this.process) {
      return;
    }
    const project = await this.projects.require();
    if (!project) {
      return;
    }
    await this.poll();
    if (this.external) {
      void vscode.window.showInformationMessage("chainlink serve is already running for this project.");
      return;
    }
    this.spawn(project);
  }

  private spawn(project: Project): void {
    this.stopRequested = false;
    this.phase = "starting";
    this.status = undefined;
    this.render();
    this.log.appendLine(`> chainlink serve  (${project.root})`);
    const child = spawnLong(["serve"], project.root);
    this.process = child;
    this.processRoot = project.root;
    let recent = "";
    const onData = (chunk: Buffer) => {
      const text = stripAnsi(chunk.toString());
      recent = (recent + text).slice(-2000);
      this.log.append(text);
      if (this.phase === "starting" && /Listening on/.test(text)) {
        this.phase = "running";
        this.render();
        this.schedulePoll(250);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err: NodeJS.ErrnoException) => {
      const missing = err.code === "ENOENT";
      const message = missing ? new ChainlinkNotFoundError(chainlinkPath()).message : `chainlink serve: ${err.message}`;
      this.log.appendLine(message);
      void (missing ? reportMissing(message) : showError(message));
    });
    child.on("close", (code, signal) => {
      if (this.process !== child) {
        return;
      }
      this.process = undefined;
      this.processRoot = undefined;
      this.phase = "stopped";
      this.status = undefined;
      this.log.appendLine(`chainlink serve exited (${signal ?? `code ${code}`})`);
      this.render();
      if (!this.stopRequested && !this.disposed) {
        const why = /error:\s*(.*)/.exec(recent)?.[1]?.trim() ?? `exited with code ${code}`;
        void vscode.window.showErrorMessage(`chainlink serve stopped: ${why}`, "Show Output", "Restart").then((pick) => {
          if (pick === "Show Output") {
            this.log.show(true);
          } else if (pick === "Restart") {
            void this.start();
          }
        });
      }
      this.schedulePoll(500);
    });
  }

  async stop(): Promise<void> {
    const child = this.process;
    if (!child) {
      if (this.external) {
        void vscode.window.showInformationMessage("This chainlink serve was started outside VS Code; stop it where it is running.");
      }
      return;
    }
    this.stopRequested = true;
    this.phase = "stopping";
    this.render();
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("close", () => {
        clearTimeout(force);
        resolve();
      });
      // serve handles Ctrl+C (SIGINT) as a clean shutdown.
      if (!child.kill(process.platform === "win32" ? undefined : "SIGINT")) {
        clearTimeout(force);
        resolve();
      }
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  showOutput(): void {
    this.log.show(true);
  }

  /** Starts serve when the workspace opens, if the user asked for that. */
  autoStart(): void {
    if (vscode.workspace.getConfiguration("chainlink").get("serve.autoStart", false) && this.projects.current) {
      void this.start();
    }
  }

  // ---------- status polling ----------

  private schedulePoll(delay?: number): void {
    if (this.disposed) {
      return;
    }
    clearTimeout(this.pollTimer);
    const interval = Math.max(500, vscode.workspace.getConfiguration("chainlink").get("serve.pollInterval", 2000));
    // Poll often while a server is up; otherwise only occasionally, to notice one started in a terminal.
    const next = delay ?? (this.process || this.external ? interval : Math.max(interval, 10000));
    this.pollTimer = setTimeout(() => void this.poll().finally(() => this.schedulePoll()), next);
  }

  private async poll(): Promise<void> {
    const project = this.projects.current;
    if (this.polling || !project) {
      return;
    }
    this.polling = true;
    try {
      // status reads the port from the project's chainlink.json, so run it from the served project.
      const cwd = this.processRoot ?? project.root;
      const res = await run(["status", "--json"], { cwd });
      const st = parseStatusOutput(res.stdout);
      this.status = st;
      this.external = !!st && !this.process;
      if (st && this.phase === "starting") {
        this.phase = "running";
      }
    } catch {
      this.status = undefined;
      this.external = false;
    } finally {
      this.polling = false;
    }
    this.render();
  }

  // ---------- UI ----------

  private render(): void {
    const item = this.item;
    if (!this.projects.current) {
      item.hide();
      return;
    }
    item.backgroundColor = undefined;
    const name = this.projects.current.name;
    const up = this.process ? this.phase : this.external ? "running" : "stopped";
    if (up === "starting") {
      item.text = "$(loading~spin) ChainLink";
      item.tooltip = "Starting chainlink serve…";
    } else if (up === "stopping") {
      item.text = "$(loading~spin) ChainLink";
      item.tooltip = "Stopping chainlink serve…";
    } else if (up === "stopped") {
      item.text = "$(play) ChainLink";
      item.tooltip = new vscode.MarkdownString(`**Sync server stopped**\n\nClick to start \`chainlink serve\` in *${name}*.`);
    } else {
      const st = this.status;
      const owner = this.process ? "" : " (started outside VS Code, on this project's port)";
      if (!st) {
        item.text = "$(radio-tower) ChainLink";
        item.tooltip = new vscode.MarkdownString(`**Sync server running**${owner}\n\nClick to stop.`);
      } else {
        const { state, detail } = syncState(st);
        const icon = { synced: "$(pass-filled)", syncing: "$(sync~spin)", waiting: "$(radio-tower)", error: "$(error)" }[state];
        const label = { synced: "Synced", syncing: "Syncing", waiting: "Waiting for Studio", error: "Sync error" }[state];
        item.text = `${icon} ChainLink: ${label}`;
        if (state === "error") {
          item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
        } else if (st.warnings.length > 0) {
          item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
        }
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown(`**Sync server running**${owner}\n\n${escapeMd(detail)}\n\n`);
        for (const w of st.warnings.slice(-5)) {
          md.appendMarkdown(`$(warning) ${escapeMd(w.message)}\n\n`);
        }
        md.appendMarkdown(this.process ? "Click to stop." : "Stop it where it was started.");
        item.tooltip = md;
      }
    }
    item.show();
  }

  private showStatusDetails(): void {
    const st = this.status;
    if (!st) {
      return;
    }
    const { detail } = syncState(st);
    const warnings = st.warnings.map((w) => `• ${w.message}`).join("\n");
    void vscode.window.showInformationMessage("chainlink serve", { modal: true, detail: [detail, warnings].filter(Boolean).join("\n\n") });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.pollTimer);
    if (this.process) {
      this.stopRequested = true;
      this.process.kill(process.platform === "win32" ? undefined : "SIGINT");
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");
}
