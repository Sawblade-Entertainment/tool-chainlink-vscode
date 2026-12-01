// Version lookups: packages come from the Wally registry (what `chainlink install` downloads from),
// tools from GitHub releases.

const wallyApi = "https://api.wally.run/v1";
const githubApi = "https://api.github.com";
const userAgent = "chainlink-vscode";

async function getJson<T>(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { headers: { "User-Agent": userAgent, ...headers }, signal });
  if (!res.ok) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (res.status === 403 && remaining === "0") {
      throw new Error("GitHub API rate limit reached; try again later");
    }
    throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

const wallyHeaders = { "Wally-Version": "0.3.2", Accept: "application/json" };

function githubHeaders(): Record<string, string> {
  const h: Record<string, string> = { Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) {
    h.Authorization = `Bearer ${token}`;
  }
  return h;
}

export interface PackageSearchResult {
  scope: string;
  name: string;
  description: string | null;
  versions: string[];
}

export async function searchPackages(query: string, signal?: AbortSignal): Promise<PackageSearchResult[]> {
  return getJson<PackageSearchResult[]>(`${wallyApi}/package-search?query=${encodeURIComponent(query)}`, wallyHeaders, signal);
}

export async function packageVersions(repo: string, signal?: AbortSignal): Promise<string[]> {
  const [scope, name] = repo.split("/");
  const meta = await getJson<{ versions: { package: { version: string } }[] }>(
    `${wallyApi}/package-metadata/${encodeURIComponent(scope)}/${encodeURIComponent(name)}`,
    wallyHeaders,
    signal,
  );
  return meta.versions.map((v) => v.package.version);
}

export interface ToolRelease {
  tag: string;
  name: string;
  prerelease: boolean;
  published: string;
}

export async function toolReleases(repo: string, signal?: AbortSignal): Promise<ToolRelease[]> {
  const [owner, name] = repo.split("/");
  const list = await getJson<{ tag_name: string; name: string | null; prerelease: boolean; draft: boolean; published_at: string }[]>(
    `${githubApi}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases?per_page=40`,
    githubHeaders(),
    signal,
  );
  return list
    .filter((r) => !r.draft)
    .map((r) => ({ tag: r.tag_name, name: r.name ?? r.tag_name, prerelease: r.prerelease, published: r.published_at }));
}

/** Where the chainlink CLI is released. */
export const chainlinkRepo = "Sawblade-Entertainment/tool-chainlink";

export interface ReleaseAsset {
  name: string;
  size: number;
  browser_download_url: string;
  /** "sha256:<hex>", set by GitHub on assets uploaded since mid-2025. */
  digest?: string | null;
}

/** The newest published (non-draft, non-prerelease) chainlink release. */
export async function latestChainlinkRelease(signal?: AbortSignal): Promise<{ tag: string; assets: ReleaseAsset[] }> {
  const rel = await getJson<{ tag_name: string; assets: ReleaseAsset[] }>(`${githubApi}/repos/${chainlinkRepo}/releases/latest`, githubHeaders(), signal);
  return { tag: rel.tag_name, assets: rel.assets ?? [] };
}

export function packageHomepage(repo: string): string {
  return `https://wally.run/package/${repo}`;
}

export function toolHomepage(repo: string): string {
  return `https://github.com/${repo}`;
}

/**
 * Sawblade's razor packages (published under the vibeonline scope), pinned to the top of the
 * package search. Only this scope counts, so a look-alike "razor*" package elsewhere is not pinned.
 */
export const pinnedPackageScope = "vibeonline";
export const knownPinnedPackages = ["razordata", "razorinput", "razormarket"];

export function isPinnedPackage(scope: string, name: string): boolean {
  return scope.toLowerCase() === pinnedPackageScope && name.toLowerCase().startsWith("razor");
}

/** The pinned razor packages with their versions, falling back to the known names when offline. */
export async function pinnedPackages(signal?: AbortSignal): Promise<PackageSearchResult[]> {
  try {
    const found = (await searchPackages("razor", signal)).filter((p) => isPinnedPackage(p.scope, p.name));
    if (found.length > 0) {
      return found.sort((a, b) => a.name.localeCompare(b.name));
    }
  } catch {
    // fall through to the known list
  }
  return knownPinnedPackages.map((name) => ({ scope: pinnedPackageScope, name, description: null, versions: [] }));
}

/** Well-known Roblox tools offered when adding a tool. */
export const suggestedTools: { repo: string; description: string }[] = [
  { repo: "Kampfkarren/selene", description: "Luau linter (chainlink check runs it when selene.toml exists)" },
  { repo: "JohnnyMorganz/StyLua", description: "Luau formatter" },
  { repo: "JohnnyMorganz/luau-lsp", description: "Luau language server (used by chainlink check)" },
  { repo: "1Axen/blink", description: "Networking code generator" },
  { repo: "seaofvoices/darklua", description: "Luau code transformer" },
  { repo: "lune-org/lune", description: "Standalone Luau runtime" },
];
