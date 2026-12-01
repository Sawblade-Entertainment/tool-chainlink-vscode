// Checks GitHub for a newer chainlink CLI release and offers to run `chainlink update`, which
// replaces ~/.chainlink/bin/chainlink and refreshes the Studio plugin.

import * as os from "os";
import * as vscode from "vscode";
import { ChainlinkNotFoundError, chainlinkPath, output, run, runWithProgress, showError } from "./cli";
import { notifyChainlinkChanged, offerInstall, offerUseInstalled, usesCustomPath } from "./installer";
import { isNewer, parseChainlinkVersion } from "./lib";
import { chainlinkRepo, latestChainlinkRelease } from "./registry";
import { ServeManager } from "./serve";

const checkInterval = 24 * 60 * 60 * 1000;
const lastCheckKey = "chainlink.cliUpdate.lastCheck";
const skippedKey = "chainlink.cliUpdate.skipped";

type Installed = { found: false } | { found: true; version: string | undefined; raw: string };

/** What `chainlink version` reports, run outside any project so no project setup kicks in. */
async function installedVersion(): Promise<Installed> {
  try {
    const res = await run(["version"], { cwd: os.homedir() });
    const raw = (res.stdout + res.stderr).trim();
    return { found: true, version: res.code === 0 ? parseChainlinkVersion(res.stdout) : undefined, raw };
  } catch (err) {
    if (err instanceof ChainlinkNotFoundError) {
      return { found: false };
    }
    throw err;
  }
}

export class CliUpdater {
  private busy = false;

  /** `state` is the extension's globalState, so the daily check and skips are per machine. */
  constructor(
    private readonly state: vscode.Memento,
    private readonly serve: ServeManager,
  ) {}

  private get enabled(): boolean {
    return vscode.workspace.getConfiguration("chainlink").get("cli.checkForUpdates", true);
  }

  /** Checks at most once a day when the workspace opens. */
  async checkOnStartup(): Promise<void> {
    if (!this.enabled) {
      return;
    }
    const since = Date.now() - this.state.get<number>(lastCheckKey, 0);
    if (since >= 0 && since < checkInterval) {
      return;
    }
    await this.check(false);
  }

  /**
   * Looks up the latest release and offers an update when it's newer. A manual check also says
   * when ChainLink is up to date or the check failed; the startup check stays quiet then.
   */
  async check(manual: boolean): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      let installed: Installed;
      try {
        installed = await installedVersion();
      } catch (err) {
        output.appendLine(`chainlink version failed: ${err instanceof Error ? err.message : err}`);
        if (manual) {
          await showError(`Could not run ChainLink to read its version: ${err instanceof Error ? err.message : err}`);
        }
        return;
      }
      if (!installed.found) {
        if (manual) {
          await offerInstall();
        }
        return;
      }
      const current = installed.version;
      if (!current) {
        output.appendLine(`Not checking for ChainLink updates: "${installed.raw}" isn't a release version.`);
        if (manual) {
          void vscode.window.showInformationMessage(
            `ChainLink at ${chainlinkPath()} reports "${installed.raw || "no version"}", which isn't a release, so there's nothing to update. Builds made from source are updated from source.`,
          );
        }
        return;
      }

      let latest: string;
      try {
        latest = (await latestChainlinkRelease()).tag;
      } catch (err) {
        output.appendLine(`ChainLink update check failed: ${err instanceof Error ? err.message : err}`);
        if (manual) {
          await showError(`Could not check for ChainLink updates: ${err instanceof Error ? err.message : err}`);
        }
        return;
      }
      await this.state.update(lastCheckKey, Date.now());
      output.appendLine(`ChainLink ${current} installed; latest release is ${latest}.`);

      if (!isNewer(current, latest)) {
        if (manual) {
          void vscode.window.showInformationMessage(`ChainLink ${current} is up to date.`);
        }
        return;
      }
      if (!manual && this.state.get<string>(skippedKey) === latest) {
        return;
      }
      await this.prompt(current, latest, manual);
    } finally {
      this.busy = false;
    }
  }

  private async prompt(current: string, latest: string, manual: boolean): Promise<void> {
    const actions = manual ? ["Update", "Release Notes"] : ["Update", "Release Notes", "Skip This Version"];
    for (;;) {
      const pick = await vscode.window.showInformationMessage(`ChainLink ${latest} is available (you have ${current}). Update now?`, ...actions);
      if (pick === "Release Notes") {
        // Opening the notes closes the notification, so ask again.
        await vscode.env.openExternal(vscode.Uri.parse(`https://github.com/${chainlinkRepo}/releases/tag/${encodeURIComponent(latest)}`));
        continue;
      }
      if (pick === "Skip This Version") {
        await this.state.update(skippedKey, latest);
      } else if (pick === "Update") {
        await this.update(latest);
      }
      return;
    }
  }

  /** Runs `chainlink update`, stopping and restarting a sync server this window started. */
  private async update(latest: string): Promise<void> {
    // The running server is the old binary (and Windows can't replace a running .exe).
    const restartServe = this.serve.ownsServer;
    if (restartServe) {
      await this.serve.stop();
    }
    let ok: boolean;
    try {
      ok = await runWithProgress(`Updating ChainLink to ${latest}`, ["update"], os.homedir());
    } finally {
      if (restartServe) {
        await this.serve.start();
      }
    }
    if (!ok) {
      return;
    }

    let now: string | undefined;
    try {
      const installed = await installedVersion();
      now = installed.found ? installed.version : undefined;
    } catch {
      now = undefined;
    }
    if (now === latest) {
      notifyChainlinkChanged(latest);
      void vscode.window.showInformationMessage(`ChainLink is updated to ${latest}, along with its Studio plugin.`);
    } else if (usesCustomPath()) {
      // `chainlink update` always installs to ~/.chainlink/bin.
      await offerUseInstalled(
        `ChainLink ${latest} is installed in ~/.chainlink/bin, but the "chainlink.path" setting points to ${chainlinkPath()}${now ? ` (still ${now})` : ""}.`,
        latest,
      );
    } else {
      await showError(`chainlink update finished, but ${chainlinkPath()} reports ${now ?? "no version"} instead of ${latest}.`);
    }
  }
}
