// Installs the chainlink CLI when it isn't on the system: downloads the latest release binary
// for this platform from GitHub, checks its SHA-256 and runs its `self-install`, which copies it
// to ~/.chainlink/bin, adds that to PATH and installs the Studio plugin.

import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import type { ReadableStream as WebReadableStream } from "stream/web";
import * as vscode from "vscode";
import { chainlinkPath, homeChainlinkBinary, onChainlinkMissing, output, showError } from "./cli";
import { chainlinkAssetName, findOnPath, sha256FromDigest, stripAnsi } from "./lib";
import { chainlinkRepo, latestChainlinkRelease } from "./registry";

const installed = new vscode.EventEmitter<string>();
/** Fires with the release tag after ChainLink is installed. */
export const onDidInstallChainlink = installed.event;

let installing: Promise<boolean> | undefined;
let prompting = false;

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function customPath(): boolean {
  return chainlinkPath() !== "chainlink" && chainlinkPath() !== homeChainlinkBinary();
}

/** Where the chainlink executable the extension would run lives, or undefined when it can't be found. */
export function resolveChainlink(): string | undefined {
  const bin = chainlinkPath();
  if (path.isAbsolute(bin) || /[\\/]/.test(bin)) {
    return isFile(bin) ? bin : undefined;
  }
  return findOnPath(bin, process.env, process.platform, isFile);
}

/** Updates the `chainlink.cliMissing` context key; returns whether the CLI was found. */
export function updateCliContext(): boolean {
  const found = resolveChainlink() !== undefined;
  void vscode.commands.executeCommand("setContext", "chainlink.cliMissing", !found);
  return found;
}

/** Offers to install ChainLink (one prompt at a time). */
export async function offerInstall(message?: string): Promise<void> {
  if (prompting || installing) {
    return;
  }
  prompting = true;
  try {
    const actions = customPath() ? ["Install ChainLink", "Open Settings"] : ["Install ChainLink"];
    const text = message ?? "The ChainLink CLI isn't installed. Install it to lint, sync with Studio and manage packages.";
    const pick = await vscode.window.showWarningMessage(text, ...actions);
    if (pick === "Install ChainLink") {
      await installChainlink();
    } else if (pick === "Open Settings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "chainlink.path");
    }
  } finally {
    prompting = false;
  }
}

/** The Install ChainLink CLI command: confirms a reinstall when it's already there. */
export async function installCommand(): Promise<void> {
  const existing = resolveChainlink();
  if (existing) {
    const pick = await vscode.window.showInformationMessage(
      `ChainLink is already installed (${existing}). Reinstall the latest release?`,
      "Reinstall",
    );
    if (pick !== "Reinstall") {
      return;
    }
  }
  await installChainlink();
}

/** Downloads and installs the latest ChainLink release. Concurrent calls share one install. */
export function installChainlink(): Promise<boolean> {
  installing ??= doInstall().finally(() => {
    installing = undefined;
  });
  return installing;
}

class Cancelled extends Error {}

async function doInstall(): Promise<boolean> {
  const asset = chainlinkAssetName(process.platform, process.arch);
  if (!asset) {
    await showError(
      `ChainLink doesn't publish a binary for ${process.platform}-${process.arch}. Build it from source: https://github.com/${chainlinkRepo}`,
    );
    return false;
  }
  output.appendLine(`Installing ChainLink (${asset})`);
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "chainlink-install-"));
  let tag: string;
  try {
    tag = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Installing ChainLink", cancellable: true },
      async (progress, token) => {
        const abort = new AbortController();
        const sub = token.onCancellationRequested(() => abort.abort());
        try {
          progress.report({ message: "finding the latest release…" });
          const rel = await latestChainlinkRelease(abort.signal);
          const found = rel.assets.find((a) => a.name === asset);
          if (!found) {
            throw new Error(`release ${rel.tag} has no ${asset}`);
          }

          const file = path.join(tmp, asset);
          output.appendLine(`Downloading ${found.browser_download_url}`);
          let shown = 0;
          const hash = await download(found.browser_download_url, file, abort.signal, (done, total) => {
            const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
            if (pct > shown) {
              progress.report({ message: `downloading ${rel.tag}… ${pct}%`, increment: pct - shown });
              shown = pct;
            }
          });
          const expected = sha256FromDigest(found.digest);
          if (expected && hash !== expected) {
            throw new Error(`the download's SHA-256 (${hash}) doesn't match the release (${expected})`);
          }
          output.appendLine(expected ? `SHA-256 verified: ${hash}` : `No checksum published for ${asset}; SHA-256 is ${hash}`);
          if (process.platform !== "win32") {
            await fs.promises.chmod(file, 0o755);
          }

          progress.report({ message: "running self-install…" });
          const code = await runLogged(file, ["self-install"], token);
          if (token.isCancellationRequested) {
            throw new Cancelled();
          }
          if (code !== 0) {
            throw new Error(`self-install exited with code ${code}`);
          }
          return rel.tag;
        } catch (err) {
          throw token.isCancellationRequested ? new Cancelled() : err;
        } finally {
          sub.dispose();
        }
      },
    );
  } catch (err) {
    if (err instanceof Cancelled) {
      output.appendLine("ChainLink install cancelled.");
      return false;
    }
    output.appendLine(`ChainLink install failed: ${err instanceof Error ? err.message : err}`);
    await showError(`Installing ChainLink failed: ${err instanceof Error ? err.message : err}`);
    return false;
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  if (!isFile(homeChainlinkBinary())) {
    await showError(`ChainLink's self-install finished but ${homeChainlinkBinary()} is missing.`);
    return false;
  }
  output.appendLine(`Installed ChainLink ${tag} to ${homeChainlinkBinary()}`);
  updateCliContext();
  installed.fire(tag);

  if (customPath() && !resolveChainlink()) {
    await offerUseInstalled(`ChainLink ${tag} is installed, but the "chainlink.path" setting points to ${chainlinkPath()}, which doesn't exist.`, tag);
    return true;
  }

  const terminals =
    process.platform === "win32"
      ? `To use \`chainlink\` in terminals, add ${path.dirname(homeChainlinkBinary())} to your PATH.`
      : "Open a new terminal to use `chainlink` there.";
  void vscode.window.showInformationMessage(`ChainLink ${tag} is installed, along with its Studio plugin. ${terminals}`, "Show Output").then((pick) => {
    if (pick) {
      output.show(true);
    }
  });
  return true;
}

/** Offers to clear a custom `chainlink.path` so the extension runs ~/.chainlink/bin/chainlink. */
export async function offerUseInstalled(message: string, tag: string): Promise<void> {
  const pick = await vscode.window.showWarningMessage(message, "Use Installed ChainLink");
  if (!pick) {
    return;
  }
  const cfg = vscode.workspace.getConfiguration("chainlink");
  await cfg.update("path", undefined, vscode.ConfigurationTarget.Global);
  if (cfg.inspect("path")?.workspaceValue !== undefined) {
    await cfg.update("path", undefined, vscode.ConfigurationTarget.Workspace);
  }
  updateCliContext();
  installed.fire(tag);
}

/** Tells listeners (the checker) that a different ChainLink is installed now. */
export function notifyChainlinkChanged(tag: string): void {
  updateCliContext();
  installed.fire(tag);
}

/** Whether `chainlink.path` points somewhere other than ~/.chainlink/bin. */
export function usesCustomPath(): boolean {
  return customPath();
}

/** Streams url to dest, returning the hex SHA-256 of what was written. */
async function download(url: string, dest: string, signal: AbortSignal, onProgress: (done: number, total: number) => void): Promise<string> {
  const res = await fetch(url, { headers: { "User-Agent": "chainlink-vscode" }, signal });
  if (!res.ok || !res.body) {
    throw new Error(`downloading ${path.basename(dest)} answered HTTP ${res.status}`);
  }
  const total = Number(res.headers.get("content-length")) || 0;
  const hash = crypto.createHash("sha256");
  let done = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      done += chunk.length;
      onProgress(done, total);
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), meter, fs.createWriteStream(dest), { signal });
  return hash.digest("hex");
}

/** Runs a command, copying its output to the ChainLink output channel. Resolves with the exit code. */
function runLogged(bin: string, args: string[], token: vscode.CancellationToken): Promise<number | null> {
  output.appendLine(`> ${path.basename(bin)} ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    const child = cp.spawn(bin, args, {
      env: { ...process.env, NO_COLOR: "1", TERM: "dumb", CHAINLINK_NO_UPDATE_CHECK: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = (c: Buffer) => output.append(stripAnsi(c.toString()));
    child.stdout.on("data", log);
    child.stderr.on("data", log);
    const sub = token.onCancellationRequested(() => child.kill());
    child.on("error", (err) => {
      sub.dispose();
      reject(err);
    });
    child.on("close", (code) => {
      sub.dispose();
      resolve(code);
    });
  });
}

/** Routes "chainlink not found" errors from the rest of the extension to the install offer. */
export function registerInstaller(): vscode.Disposable {
  onChainlinkMissing((message) => offerInstall(message));
  return installed;
}
