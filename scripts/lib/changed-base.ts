import { spawnSync } from "node:child_process";

/** Ordered fallback comparison refs when no `trunk.<owner>/<name>.branch` or `origin/HEAD` exists. */
export const CHANGED_COMPARISON_REFS = [
  "origin/main",
  "main",
  "upstream/dev",
  "origin/dev",
  "dev",
] as const;

export interface ResolveChangedBaseOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  includeUpstreamTracking?: boolean;
  hasRef?: (ref: string) => boolean;
  gitValue?: (args: string[]) => string | null;
}

/** Parse `<owner>/<repo>` from an HTTPS or SSH git remote URL. */
export function parseOriginRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  const match = /(?:^|:\/\/[^/]+\/|:)([^/:]+\/[^/:]+)$/.exec(trimmed);
  return match ? match[1]! : null;
}

function defaultHasCommitRef(ref: string, cwd: string, env?: Record<string, string | undefined>): boolean {
  try {
    const probe = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd,
      env,
      stdio: "ignore",
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function defaultGitValue(args: string[], cwd: string, env?: Record<string, string | undefined>): string | null {
  try {
    const probe = spawnSync("git", args, {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (probe.status !== 0) return null;
    const out = (probe.stdout ?? "").trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Resolve the comparison ref for `--changed` / changed-only GUI checks:
 * optional `@{u}` (when requested) -> `trunk.<owner>/<name>.branch` -> `origin/HEAD`
 * -> `origin/main` -> `main` -> `upstream/dev` -> `origin/dev` -> `dev`.
 */
export function resolveChangedBaseRef(options: ResolveChangedBaseOptions): string | null {
  const hasRef = options.hasRef ?? ((ref: string) => defaultHasCommitRef(ref, options.cwd, options.env));
  const gitValue = options.gitValue ?? ((args: string[]) => defaultGitValue(args, options.cwd, options.env));

  if (options.includeUpstreamTracking && hasRef("@{u}")) return "@{u}";

  const originUrl = gitValue(["remote", "get-url", "origin"]);
  const slug = originUrl ? parseOriginRepoSlug(originUrl) : null;
  if (slug) {
    const configured = gitValue(["config", "--get", `trunk.${slug}.branch`]);
    if (configured) {
      const normalized = configured.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
      if (hasRef(`origin/${normalized}`)) return `origin/${normalized}`;
      if (hasRef(normalized)) return normalized;
    }
  }

  const originHead = gitValue(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead && hasRef(originHead)) return originHead;

  return CHANGED_COMPARISON_REFS.find(hasRef) ?? null;
}
