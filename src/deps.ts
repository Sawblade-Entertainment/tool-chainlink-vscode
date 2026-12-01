import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { output, runWithProgress } from "./cli";
import { Dependency, compareVersions, defaultAlias, isNewer, isPrerelease, latestVersion, replaceSpecInToml, splitSpec } from "./lib";
import { Projects } from "./project";
import { packageHomepage, packageVersions, pinnedPackages, searchPackages, suggestedTools, toolHomepage, toolReleases } from "./registry";

class DepItem extends vscode.TreeItem {
  constructor(readonly dep: Dependency, latest: string | undefined, lookupError: string | undefined) {
    super(dep.alias, vscode.TreeItemCollapsibleState.None);
    const outdated = !!latest && isNewer(dep.version, latest);
    this.description = outdated ? `${dep.version} → ${latest}` : dep.version || dep.spec;
    this.contextValue = outdated ? "dep-outdated" : "dep";
    const kind = dep.kind === "tool" ? "Tool" : "Package";
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${dep.alias}** — ${kind}\n\n\`${dep.spec}\``);
    if (dep.kind === "package") {
      md.appendMarkdown(`\n\nSyncs to \`ReplicatedStorage.packages.${dep.alias}\` · \`use "${dep.alias}"\``);
    }
    if (outdated) {
      md.appendMarkdown(`\n\n$(arrow-up) ${latest} is available`);
    } else if (latest) {
      md.appendMarkdown(`\n\n$(check) Latest`);
    } else if (lookupError) {
      md.appendMarkdown(`\n\n$(warning) Could not look up versions: ${lookupError}`);
    }
    this.tooltip = md;
    const icon = dep.kind === "tool" ? "tools" : "package";
    this.iconPath = outdated ? new vscode.ThemeIcon(icon, new vscode.ThemeColor("charts.yellow")) : new vscode.ThemeIcon(icon);
  }
}

class DepProvider implements vscode.TreeDataProvider<DepItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly kind: Dependency["kind"], private readonly manager: DependencyManager) {}

  refresh(): void {
    this.changed.fire();
  }

  getTreeItem(item: DepItem): vscode.TreeItem {
    return item;
  }

  getChildren(): DepItem[] {
    const deps = this.manager.dependencies(this.kind);
    return deps.map((d) => new DepItem(d, this.manager.latest.get(this.key(d)), this.manager.lookupErrors.get(this.key(d))));
  }

  private key(d: Dependency): string {
    return `${d.kind}:${d.repo}`;
  }
}

/** The Tools and Packages views, and the commands that change chain.toml through the CLI. */
export class DependencyManager implements vscode.Disposable {
  /** Latest known version per `kind:repo`. */
  readonly latest = new Map<string, string>();
  readonly lookupErrors = new Map<string, string>();
  private readonly tools = new DepProvider("tool", this);
  private readonly packages = new DepProvider("package", this);
  private readonly disposables: vscode.Disposable[] = [];
  private lookedUp = new Set<string>();

  constructor(private readonly projects: Projects) {
    const toolsView = vscode.window.createTreeView("chainlink.tools", { treeDataProvider: this.tools });
    const packagesView = vscode.window.createTreeView("chainlink.packages", { treeDataProvider: this.packages });
    this.disposables.push(
      toolsView,
      packagesView,
      projects.onDidChange(() => {
        this.render();
        void this.lookupLatest(false);
      }),
    );
    const updateBadges = () => {
      const count = (kind: Dependency["kind"]) => this.dependencies(kind).filter((d) => this.isOutdated(d)).length;
      const badge = (n: number): vscode.ViewBadge | undefined => (n > 0 ? { value: n, tooltip: `${n} update(s) available` } : undefined);
      toolsView.badge = badge(count("tool"));
      packagesView.badge = badge(count("package"));
      const err = projects.chainError;
      toolsView.message = packagesView.message = err ? `chain.toml could not be read: ${err}` : undefined;
    };
    this.disposables.push(this.tools.onDidChangeTreeData(updateBadges), this.packages.onDidChangeTreeData(updateBadges));
  }

  dependencies(kind: Dependency["kind"]): Dependency[] {
    const chain = this.projects.chain;
    return chain ? (kind === "tool" ? chain.tools : chain.packages) : [];
  }

  private isOutdated(d: Dependency): boolean {
    const latest = this.latest.get(`${d.kind}:${d.repo}`);
    return !!latest && isNewer(d.version, latest);
  }

  private render(): void {
    this.tools.refresh();
    this.packages.refresh();
  }

  /** Looks up the newest version of every dependency. `force` re-checks ones already looked up. */
  async lookupLatest(force: boolean): Promise<void> {
    if (!vscode.workspace.getConfiguration("chainlink").get("dependencies.checkForUpdates", true)) {
      return;
    }
    const all = [...this.dependencies("tool"), ...this.dependencies("package")].filter((d) => splitSpec(d.spec));
    const todo = all.filter((d) => force || !this.lookedUp.has(`${d.kind}:${d.repo}`));
    if (todo.length === 0) {
      return;
    }
    await Promise.all(
      todo.map(async (d) => {
        const key = `${d.kind}:${d.repo}`;
        this.lookedUp.add(key);
        try {
          const versions = d.kind === "tool" ? (await toolReleases(d.repo)).map((r) => r.tag) : await packageVersions(d.repo);
          const latest = latestVersion(versions, d.version);
          if (latest) {
            this.latest.set(key, latest);
          }
          this.lookupErrors.delete(key);
        } catch (err) {
          this.lookupErrors.set(key, err instanceof Error ? err.message : String(err));
          output.appendLine(`Could not look up versions of ${d.repo}: ${err}`);
        }
      }),
    );
    this.render();
  }

  // ---------- commands ----------

  async refresh(): Promise<void> {
    this.projects.reload();
    await vscode.window.withProgress({ location: { viewId: "chainlink.packages" } }, () =>
      vscode.window.withProgress({ location: { viewId: "chainlink.tools" } }, () => this.lookupLatest(true)),
    );
  }

  async install(): Promise<boolean> {
    const project = await this.projects.require();
    if (!project) {
      return false;
    }
    const ok = await runWithProgress("ChainLink: Installing tools and packages", ["install", "-y"], project.root);
    if (ok) {
      void vscode.window.setStatusBarMessage("$(check) ChainLink: tools and packages installed", 4000);
    }
    return ok;
  }

  async addPackage(): Promise<void> {
    const project = await this.projects.require();
    if (!project) {
      return;
    }
    const picked = await pickPackage(this.dependencies("package"));
    if (!picked) {
      return;
    }
    const version = picked.version ?? (await pickVersion("package", picked.repo));
    if (!version) {
      return;
    }
    await this.add("package", `${picked.repo}@${version}`);
  }

  async addTool(): Promise<void> {
    const project = await this.projects.require();
    if (!project) {
      return;
    }
    const picked = await pickTool();
    if (!picked) {
      return;
    }
    const version = picked.version ?? (await pickVersion("tool", picked.repo));
    if (!version) {
      return;
    }
    await this.add("tool", `${picked.repo}@${version}`);
  }

  private async add(kind: Dependency["kind"], spec: string): Promise<void> {
    const project = await this.projects.require();
    if (!project) {
      return;
    }
    const alias = defaultAlias(spec);
    if (kind === "package" && alias && alias !== alias.toLowerCase()) {
      const go = await vscode.window.showWarningMessage(
        `Package names should be lowercase: use "${alias}" would be treated as a Roblox service. Add it anyway?`,
        { modal: true },
        "Add",
      );
      if (!go) {
        return;
      }
    }
    const existing = this.dependencies(kind).find((d) => d.alias.toLowerCase() === alias?.toLowerCase());
    if (existing && existing.spec !== spec) {
      const go = await vscode.window.showWarningMessage(`${existing.alias} is already ${existing.spec}. Replace it with ${spec}?`, { modal: true }, "Replace");
      if (!go) {
        return;
      }
    }
    const ok = await runWithProgress(`ChainLink: Adding ${spec}`, ["add", spec, kind === "tool" ? "--tool" : "--package"], project.root);
    this.projects.reload();
    if (ok && (await this.install())) {
      void vscode.window.showInformationMessage(
        kind === "package" ? `Added ${spec}. Use it with use "${alias}".` : `Added ${spec}.`,
      );
    }
    this.render();
  }

  async update(item?: DepItem): Promise<void> {
    const dep = item?.dep;
    if (!dep) {
      return;
    }
    const latest = this.latest.get(`${dep.kind}:${dep.repo}`);
    if (!latest) {
      return;
    }
    await this.setVersion(dep, latest);
  }

  async updateAll(): Promise<void> {
    await this.lookupLatest(false);
    const outdated = [...this.dependencies("tool"), ...this.dependencies("package")].filter((d) => this.isOutdated(d));
    if (outdated.length === 0) {
      void vscode.window.showInformationMessage("All tools and packages are up to date.");
      return;
    }
    const picks = await vscode.window.showQuickPick(
      outdated.map((d) => ({
        label: d.alias,
        description: `${d.version} → ${this.latest.get(`${d.kind}:${d.repo}`)}`,
        detail: d.kind === "tool" ? "Tool" : "Package",
        picked: true,
        dep: d,
      })),
      { canPickMany: true, placeHolder: "Update these tools and packages" },
    );
    if (!picks || picks.length === 0) {
      return;
    }
    for (const p of picks) {
      if (!(await this.writeVersion(p.dep, this.latest.get(`${p.dep.kind}:${p.dep.repo}`)!))) {
        return;
      }
    }
    this.projects.reload();
    await this.install();
    this.render();
  }

  async changeVersion(item?: DepItem): Promise<void> {
    const dep = item?.dep;
    if (!dep) {
      return;
    }
    const version = await pickVersion(dep.kind, dep.repo, dep.version);
    if (version && version !== dep.version) {
      await this.setVersion(dep, version);
    }
  }

  private async setVersion(dep: Dependency, version: string): Promise<void> {
    if (await this.writeVersion(dep, version)) {
      this.projects.reload();
      await this.install();
      this.render();
    }
  }

  /** Points an entry at a new version: `chainlink add` when the key is the default one, else an in-place edit that keeps the alias. */
  private async writeVersion(dep: Dependency, version: string): Promise<boolean> {
    const project = await this.projects.require();
    if (!project) {
      return false;
    }
    const spec = `${dep.repo}@${version}`;
    if (defaultAlias(spec) === dep.alias) {
      return runWithProgress(`ChainLink: Updating ${dep.alias} to ${version}`, ["add", spec, dep.kind === "tool" ? "--tool" : "--package"], project.root);
    }
    const file = path.join(project.root, "chain.toml");
    const text = fs.readFileSync(file, "utf8");
    const next = replaceSpecInToml(text, dep.kind, dep.alias, spec);
    if (next === undefined) {
      void vscode.window.showErrorMessage(`Could not find ${dep.alias} in chain.toml.`);
      return false;
    }
    fs.writeFileSync(file, next);
    output.appendLine(`Set ${dep.alias} = "${spec}" in chain.toml`);
    return true;
  }

  async remove(item?: DepItem): Promise<void> {
    const dep = item?.dep;
    const project = await this.projects.require();
    if (!dep || !project) {
      return;
    }
    const go = await vscode.window.showWarningMessage(`Remove ${dep.alias} (${dep.spec}) from chain.toml?`, { modal: true }, "Remove");
    if (!go) {
      return;
    }
    await runWithProgress(`ChainLink: Removing ${dep.alias}`, ["remove", dep.alias], project.root);
    this.projects.reload();
    this.render();
  }

  openHomepage(item?: DepItem): void {
    const dep = item?.dep;
    if (dep) {
      void vscode.env.openExternal(vscode.Uri.parse(dep.kind === "tool" ? toolHomepage(dep.repo) : packageHomepage(dep.repo)));
    }
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

// ---------- pickers ----------

interface Picked {
  repo: string;
  version?: string;
}

const repoRe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A live search of the Wally registry; typing a full scope/name@version adds it directly. */
function pickPackage(installed: Dependency[]): Promise<Picked | undefined> {
  type Item = vscode.QuickPickItem & { target?: Picked };
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = "Add Package";
  qp.placeholder = "Search the Wally registry, or type scope/name@version";
  // Razor packages are suggested while the box is empty; once the user types, only search results show.
  qp.matchOnDescription = false;
  let timer: NodeJS.Timeout | undefined;
  let abort: AbortController | undefined;
  let results: Item[] = [];
  let pinned: Item[] = [];

  const installedVersion = (repo: string) => installed.find((d) => d.repo.toLowerCase() === repo.toLowerCase())?.version;
  const describe = (repo: string, versions: string[]) => {
    const latest = latestVersion(versions) ?? versions.at(-1);
    const have = installedVersion(repo);
    return [latest, have ? `installed ${have}` : ""].filter(Boolean).join(" · ") || undefined;
  };
  const pinnedLoad = new AbortController();
  qp.busy = true;
  void pinnedPackages(pinnedLoad.signal).then((found) => {
    if (pinnedLoad.signal.aborted) {
      return;
    }
    pinned = [
      { label: "Suggested", kind: vscode.QuickPickItemKind.Separator },
      ...found.map((p) => ({
        label: `$(pinned) ${p.scope}/${p.name}`,
        description: describe(`${p.scope}/${p.name}`, p.versions),
        detail: p.description ?? undefined,
        target: { repo: `${p.scope}/${p.name}` },
      })),
    ];
    qp.busy = false;
    show();
  });

  const typed = (value: string): Item[] => {
    const v = value.trim();
    const spec = splitSpec(v);
    if (spec) {
      return [{ label: `$(add) Add ${v}`, alwaysShow: true, target: { repo: spec.repo, version: spec.version } }];
    }
    if (repoRe.test(v)) {
      return [{ label: `$(add) Add ${v}`, description: "choose a version next", alwaysShow: true, target: { repo: v } }];
    }
    return [];
  };
  const show = () => {
    const searchHeader: Item[] = results.length > 0 ? [{ label: "Wally registry", kind: vscode.QuickPickItemKind.Separator }] : [];
    qp.items = qp.value.trim() ? [...typed(qp.value), ...searchHeader, ...results] : pinned;
  };
  const search = (value: string) => {
    abort?.abort();
    const query = value.trim().replace(/@.*$/, "");
    if (query.length < 2) {
      results = [];
      qp.busy = false;
      show();
      return;
    }
    abort = new AbortController();
    const signal = abort.signal;
    qp.busy = true;
    searchPackages(query, signal)
      .then((found) => {
        if (signal.aborted) {
          return;
        }
        results = found.map((p) => ({
          label: `${p.scope}/${p.name}`,
          description: describe(`${p.scope}/${p.name}`, p.versions),
          detail: p.description ?? undefined,
          alwaysShow: true,
          target: { repo: `${p.scope}/${p.name}` },
        }));
        if (results.length === 0) {
          results = [{ label: "No packages found", alwaysShow: true }];
        }
        show();
      })
      .catch((err) => {
        if (!signal.aborted) {
          results = [{ label: `$(warning) Search failed: ${err instanceof Error ? err.message : err}`, alwaysShow: true }];
          show();
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          qp.busy = false;
        }
      });
  };

  return new Promise((resolve) => {
    qp.onDidChangeValue((value) => {
      show();
      clearTimeout(timer);
      timer = setTimeout(() => search(value), 250);
    });
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0];
      if (item?.target) {
        resolve(item.target);
        qp.hide();
      }
    });
    qp.onDidHide(() => {
      clearTimeout(timer);
      abort?.abort();
      pinnedLoad.abort();
      qp.dispose();
      resolve(undefined);
    });
    qp.show();
  });
}

/** Suggested tools plus free entry of owner/repo or owner/repo@tag. */
function pickTool(): Promise<Picked | undefined> {
  type Item = vscode.QuickPickItem & { target?: Picked };
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = "Add Tool";
  qp.placeholder = "GitHub owner/repo (or owner/repo@tag) of a tool with release binaries";
  const suggestions: Item[] = suggestedTools.map((t) => ({ label: t.repo, description: t.description, target: { repo: t.repo } }));
  qp.items = suggestions;
  return new Promise((resolve) => {
    qp.onDidChangeValue((value) => {
      const v = value.trim();
      const spec = splitSpec(v);
      const extra: Item[] = spec
        ? [{ label: `$(add) Add ${v}`, alwaysShow: true, target: { repo: spec.repo, version: spec.version } }]
        : repoRe.test(v)
          ? [{ label: `$(add) Add ${v}`, description: "choose a release next", alwaysShow: true, target: { repo: v } }]
          : [];
      qp.items = [...extra, ...suggestions];
    });
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0];
      if (item?.target) {
        resolve(item.target);
        qp.hide();
      }
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve(undefined);
    });
    qp.show();
  });
}

/** Lists versions (Wally) or releases (GitHub), newest first. */
async function pickVersion(kind: Dependency["kind"], repo: string, current?: string): Promise<string | undefined> {
  type Item = vscode.QuickPickItem & { version?: string };
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = `${repo}: choose a version`;
  qp.placeholder = "Loading versions…";
  qp.busy = true;
  qp.show();
  const result = new Promise<string | undefined>((resolve) => {
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0];
      const typed = qp.value.trim();
      if (item?.version) {
        resolve(item.version);
        qp.hide();
      } else if (typed) {
        resolve(typed);
        qp.hide();
      }
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve(undefined);
    });
  });
  try {
    let items: Item[];
    if (kind === "tool") {
      const releases = await toolReleases(repo);
      items = releases.map((r) => ({
        label: r.tag,
        description: [r.tag === current ? "current" : "", r.prerelease ? "pre-release" : "", r.published ? new Date(r.published).toLocaleDateString() : ""].filter(Boolean).join(" · "),
        version: r.tag,
      }));
    } else {
      const versions = (await packageVersions(repo)).sort((a, b) => compareVersions(b, a));
      items = versions.map((v) => ({
        label: v,
        description: [v === current ? "current" : "", isPrerelease(v) ? "pre-release" : ""].filter(Boolean).join(" · "),
        version: v,
      }));
    }
    if (items.length === 0) {
      qp.placeholder = kind === "tool" ? "No releases found. Type a tag and press Enter." : "No versions found. Type a version and press Enter.";
    } else {
      qp.items = items;
      qp.placeholder = "Pick a version (or type one and press Enter)";
      const latestStable = items.find((i) => !i.description?.includes("pre-release"));
      if (latestStable) {
        qp.activeItems = [latestStable];
      }
    }
  } catch (err) {
    qp.placeholder = `Could not list versions (${err instanceof Error ? err.message : err}). Type one and press Enter.`;
  } finally {
    qp.busy = false;
  }
  return result;
}
