import * as cp from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { stripAnsi } from "./lib";

export const output = vscode.window.createOutputChannel("ChainLink");

/** The chainlink executable: the `chainlink.path` setting, falling back to ~/.chainlink/bin. */
export function chainlinkPath(): string {
  const configured = vscode.workspace.getConfiguration("chainlink").get<string>("path", "chainlink").trim() || "chainlink";
  if (configured !== "chainlink") {
    return configured.startsWith("~") ? path.join(os.homedir(), configured.slice(1)) : configured;
  }
  // Editors started from the Dock / Start menu often miss the PATH entry self-install added.
  const home = homeChainlinkBinary();
  return fs.existsSync(home) ? home : configured;
}

/** Where `chainlink self-install` puts the binary. */
export function homeChainlinkBinary(): string {
  return path.join(os.homedir(), ".chainlink", "bin", process.platform === "win32" ? "chainlink.exe" : "chainlink");
}

function childEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NO_COLOR: "1", TERM: "dumb" };
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  token?: vscode.CancellationToken;
  stdin?: string;
  /** Called with each complete line from stdout and stderr. */
  onLine?: (line: string) => void;
  /** Log the command and its output to the ChainLink output channel. */
  log?: boolean;
}

export class ChainlinkNotFoundError extends Error {
  constructor(bin: string) {
    super(`Could not run "${bin}". Install ChainLink or set "chainlink.path".`);
  }
}

let missingHandler: ((message: string) => Promise<void>) | undefined;

/** Sets what happens when chainlink can't be found (the installer offers to install it). */
export function onChainlinkMissing(handler: (message: string) => Promise<void>): void {
  missingHandler = handler;
}

/** Reports that chainlink can't be run, offering to install it when the installer is registered. */
export async function reportMissing(message: string): Promise<void> {
  if (missingHandler) {
    await missingHandler(message);
  } else {
    await showError(message);
  }
}

/** Shows an error from running chainlink, offering an install when it wasn't found. */
export async function reportError(err: unknown): Promise<void> {
  if (err instanceof ChainlinkNotFoundError) {
    await reportMissing(err.message);
  } else {
    await showError(String(err instanceof Error ? err.message : err));
  }
}

/** Runs `chainlink <args>` to completion. Rejects only when the process cannot start. */
export function run(args: string[], opts: RunOptions): Promise<RunResult> {
  const bin = chainlinkPath();
  if (opts.log) {
    output.appendLine(`> chainlink ${args.join(" ")}`);
  }
  return new Promise((resolve, reject) => {
    let child: cp.ChildProcess;
    try {
      child = cp.spawn(bin, args, { cwd: opts.cwd, env: childEnv(), windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    const partial = { out: "", err: "" };
    const feed = (which: "out" | "err", chunk: Buffer) => {
      const text = chunk.toString();
      if (which === "out") {
        stdout += text;
      } else {
        stderr += text;
      }
      if (!opts.onLine && !opts.log) {
        return;
      }
      const lines = (partial[which] + text).split(/\r?\n/);
      partial[which] = lines.pop() ?? "";
      for (const line of lines) {
        emit(line);
      }
    };
    const emit = (line: string) => {
      const clean = stripAnsi(line);
      if (opts.log) {
        output.appendLine(clean);
      }
      opts.onLine?.(clean);
    };
    child.stdout?.on("data", (c: Buffer) => feed("out", c));
    child.stderr?.on("data", (c: Buffer) => feed("err", c));
    const cancel = opts.token?.onCancellationRequested(() => child.kill());
    child.on("error", (err: NodeJS.ErrnoException) => {
      cancel?.dispose();
      reject(err.code === "ENOENT" ? new ChainlinkNotFoundError(bin) : err);
    });
    child.on("close", (code) => {
      cancel?.dispose();
      for (const rest of [partial.out, partial.err]) {
        if (rest) {
          emit(rest);
        }
      }
      resolve({ code, stdout, stderr });
    });
    if (opts.stdin !== undefined) {
      child.stdin?.end(opts.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

/** Starts a long-running `chainlink <args>` (serve, ui). */
export function spawnLong(args: string[], cwd: string): cp.ChildProcess {
  return cp.spawn(chainlinkPath(), args, { cwd, env: childEnv(), windowsHide: true });
}

/** The last meaningful line of a failed command, for an error message. */
export function errorSummary(res: RunResult): string {
  const lines = stripAnsi(res.stderr + "\n" + res.stdout)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const err = [...lines].reverse().find((l) => /^error:/i.test(l));
  return (err ?? lines.at(-1) ?? `exited with code ${res.code}`).replace(/^error:\s*/i, "");
}

export async function showError(message: string): Promise<void> {
  const pick = await vscode.window.showErrorMessage(message, "Show Output");
  if (pick === "Show Output") {
    output.show(true);
  }
}

/**
 * Runs a project-changing command (install, add, remove, assets) with a progress notification,
 * logging to the output channel. Returns true on success.
 */
export async function runWithProgress(title: string, args: string[], cwd: string, onLine?: (line: string, report: (m: string) => void) => void): Promise<boolean> {
  try {
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (progress, token) =>
        run(args, {
          cwd,
          token,
          log: true,
          onLine: (line) => {
            if (onLine) {
              onLine(line, (message) => progress.report({ message }));
            } else if (line.trim()) {
              progress.report({ message: line.trim() });
            }
          },
        }),
    );
    if (res.code !== 0) {
      await showError(`chainlink ${args[0]} failed: ${errorSummary(res)}`);
      return false;
    }
    return true;
  } catch (err) {
    await reportError(err);
    return false;
  }
}
