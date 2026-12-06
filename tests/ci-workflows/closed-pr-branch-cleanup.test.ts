/**
 * Deletion planning for .github/scripts/closed-pr-branch-cleanup.cjs.
 *
 * The job reports eligibility only. A branch name reused for new work can
 * have closed pull requests from a previous tip, so a name match alone must
 * never make the branch eligible.
 */
import { describe, expect, test } from "bun:test";

/**
 * Dynamic import rather than `require`: the repo's other CommonJS-helper tests reach for
 * `await import(...)` (ci-workflows.test.ts:5030), and a `no-require-imports` suppression
 * here would be a new lint suppression for a problem that has a supported spelling.
 */
interface CleanupModule {
  DEFAULT_GRACE_DAYS: number;
  KEEP_REASONS: Record<string, string>;
  PROTECTED_BRANCHES: string[];
  isProtectedBranch: (name: string) => boolean;
  planClosedPrBranchDeletions: (input: {
    pullRequests?: unknown[];
    branches?: unknown[];
    now?: number;
    graceDays?: number;
  }) => { deletions: { branch: string; pullRequests: number[] }[]; keeps: { branch: string; reason: string }[] };
  collectClosedPrCleanupInputs: (input: {
    github: unknown;
    owner: string;
    repo: string;
    core?: { info?: (msg: string) => void; warning?: (msg: string) => void };
    now?: number;
    maxPages?: number;
    maxHeadQueries?: number;
    sleep?: (ms: number) => Promise<void>;
  }) => Promise<{ branches: Array<{ name: string; oid?: string }>; pullRequests: unknown[]; uncheckedCount: number }>;
  withGitHubRetry: <T>(fn: () => Promise<T>, opts?: { sleep?: (ms: number) => Promise<void>; maxRetries?: number }) => Promise<T>;
}

const cleanup = await import("../../.github/scripts/closed-pr-branch-cleanup.cjs") as unknown as CleanupModule & { default?: CleanupModule };
// A .cjs module reached through ESM interop may arrive under `default`; taking whichever
// carries the planner keeps the test honest about what it is calling.
const api: CleanupModule = typeof cleanup.planClosedPrBranchDeletions === "function"
  ? cleanup
  : cleanup.default!;
const { KEEP_REASONS, collectClosedPrCleanupInputs, planClosedPrBranchDeletions, withGitHubRetry } = api;

const NOW = Date.parse("2026-08-27T00:00:00Z");
const LONG_AGO = new Date(NOW - 90 * 24 * 60 * 60 * 1000).toISOString();
const OLD_TIP = "a".repeat(40);
const NEW_TIP = "b".repeat(40);

function closedPr(over: Record<string, unknown> = {}) {
  return {
    number: 42,
    state: "CLOSED",
    merged: false,
    closedAt: LONG_AGO,
    headRefName: "codex/some-work",
    headRefOid: OLD_TIP,
    baseRefName: "dev",
    isCrossRepository: false,
    ...over,
  };
}

function plan(pullRequests: unknown[], branches: unknown[]) {
  return planClosedPrBranchDeletions({ pullRequests, branches, now: NOW, graceDays: 14 });
}

function keepReason(result: ReturnType<typeof plan>, branch: string): string | undefined {
  return result.keeps.find(k => k.branch === branch)?.reason;
}

describe("closed-PR branch cleanup planning", () => {
  test("an abandoned branch still at the closed PR tip is eligible", () => {
    const result = plan(
      [closedPr()],
      [{ name: "codex/some-work", oid: OLD_TIP }],
    );
    expect(result.deletions).toEqual([{ branch: "codex/some-work", pullRequests: [42] }]);
  });

  test("an abandoned ingw branch still at the closed PR tip is eligible", () => {
    const result = plan(
      [closedPr({ headRefName: "ingw/some-work" })],
      [{ name: "ingw/some-work", oid: OLD_TIP }],
    );
    expect(result.deletions).toEqual([{ branch: "ingw/some-work", pullRequests: [42] }]);
  });

  test("a persistent branch outside disposable namespaces is kept", () => {
    const branch = "release/maintenance";
    const result = plan(
      [closedPr({ headRefName: branch })],
      [{ name: branch, oid: OLD_TIP }],
    );
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, branch)).toBe(KEEP_REASONS.OUTSIDE_DISPOSABLE_NAMESPACE);
  });

  test("near-miss prefixes do not enter disposable namespaces", () => {
    for (const branch of ["codexx/some-work", "ingw2/some-work"]) {
      const result = plan(
        [closedPr({ headRefName: branch })],
        [{ name: branch, oid: OLD_TIP }],
      );
      expect(result.deletions).toEqual([]);
      expect(keepReason(result, branch)).toBe(KEEP_REASONS.OUTSIDE_DISPOSABLE_NAMESPACE);
    }
  });

  test("Unicode whitespace preserves ref identity and cannot create a namespace match", () => {
    const trailing = "codex/some-work\u00a0";
    const collision = plan(
      [closedPr({ headRefName: trailing })],
      [
        { name: "codex/some-work", oid: NEW_TIP },
        { name: trailing, oid: OLD_TIP },
      ],
    );
    expect(collision.deletions).toEqual([{ branch: trailing, pullRequests: [42] }]);

    const leading = "\u00a0codex/some-work";
    const outside = plan(
      [closedPr({ headRefName: leading })],
      [{ name: leading, oid: OLD_TIP }],
    );
    expect(outside.deletions).toEqual([]);
    expect(keepReason(outside, leading)).toBe(KEEP_REASONS.OUTSIDE_DISPOSABLE_NAMESPACE);
  });

  test("BUG-R4: a branch reused for new work is kept, not deleted", () => {
    // Same NAME, different tip. Before the SHA guard this returned a deletion
    // for a branch carrying commits that had never been in any pull request.
    const result = plan(
      [closedPr()],
      [{ name: "codex/some-work", oid: NEW_TIP }],
    );
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, "codex/some-work")).toBe(KEEP_REASONS.MOVED_SINCE_CLOSE);
  });

  test("a tip matching ANY of several closed PRs is enough", () => {
    // Reopening and reclosing a branch, or two PRs from the same head, must not
    // make the branch undeletable forever - matching one closed head is the bar.
    const result = plan(
      [
        closedPr({ number: 7, headRefOid: OLD_TIP }),
        closedPr({ number: 9, headRefOid: NEW_TIP }),
      ],
      [{ name: "codex/some-work", oid: NEW_TIP }],
    );
    expect(result.deletions).toEqual([{ branch: "codex/some-work", pullRequests: [7, 9] }]);
  });

  test("an unknown current tip is kept", () => {
    // A bare string carries no tip. An older caller passing names gets the
    // conservative answer rather than the old destructive one.
    const result = plan([closedPr()], ["codex/some-work"]);
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, "codex/some-work")).toBe(KEEP_REASONS.UNKNOWN_HEAD_SHA);
  });

  test("an unknown closed head SHA is kept", () => {
    const result = plan(
      [closedPr({ headRefOid: null })],
      [{ name: "codex/some-work", oid: OLD_TIP }],
    );
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, "codex/some-work")).toBe(KEEP_REASONS.UNKNOWN_HEAD_SHA);
  });

  test("SHA comparison ignores case", () => {
    // The REST and GraphQL APIs disagree about case. A case-sensitive compare
    // would keep every branch and quietly turn the job into a no-op.
    const result = plan(
      [closedPr({ headRefOid: OLD_TIP.toUpperCase() })],
      [{ name: "codex/some-work", oid: OLD_TIP }],
    );
    expect(result.deletions).toHaveLength(1);
  });

  test("the existing safety rules still hold ahead of the tip check", () => {
    // Each of these must win BEFORE the SHA comparison, so a matching tip cannot
    // override them. Asserted through the keep reason, not just the empty
    // deletion list: the reason is what proves which rule fired.
    const at = (name: string, oid: string | null = OLD_TIP) => [{ name, oid }];

    const merged = plan([closedPr({ merged: true })], at("codex/some-work"));
    expect(keepReason(merged, "codex/some-work")).toBe(KEEP_REASONS.MERGED);

    const open = plan([closedPr({ state: "OPEN" })], at("codex/some-work"));
    expect(keepReason(open, "codex/some-work")).toBe(KEEP_REASONS.OPEN);

    const fork = plan([closedPr({ isCrossRepository: true })], at("codex/some-work"));
    expect(keepReason(fork, "codex/some-work")).toBe(KEEP_REASONS.CROSS_REPOSITORY);

    const stacked = plan(
      [
        closedPr(),
        closedPr({ number: 43, state: "OPEN", headRefName: "codex/child", baseRefName: "codex/some-work" }),
      ],
      at("codex/some-work"),
    );
    expect(keepReason(stacked, "codex/some-work")).toBe(KEEP_REASONS.BASE_OF_OPEN);

    const recent = plan(
      [closedPr({ closedAt: new Date(NOW - 60 * 60 * 1000).toISOString() })],
      at("codex/some-work"),
    );
    expect(keepReason(recent, "codex/some-work")).toBe(KEEP_REASONS.WITHIN_GRACE);

    const protectedBranch = plan([closedPr({ headRefName: "dev" })], at("dev"));
    expect(keepReason(protectedBranch, "dev")).toBe(KEEP_REASONS.PROTECTED);
  });

  test("a branch no pull request ever used is out of scope entirely", () => {
    // Neither deleted nor reported as a keep: this job only speaks about
    // branches it can attribute to a pull request.
    const result = plan([closedPr()], [{ name: "codex/never-a-pr", oid: NEW_TIP }]);
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, "codex/never-a-pr")).toBeUndefined();
  });

  test("skips PR queries when no disposable branch exists and lists all PR states per disposable head", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    let attempt = 0;
    const clean = await collectClosedPrCleanupInputs({
      owner: "williamacallahan",
      repo: "opencodex",
      sleep: async (ms) => { sleeps.push(ms); },
      github: {
        rest: {
          repos: {
            listBranches: async ({ page }: { page: number }) => {
              calls.push(`branches:p${page}`);
              return { headers: {}, data: [{ name: "main", protected: true, commit: { sha: OLD_TIP } }, { name: "codex/protected", protected: true, commit: { sha: OLD_TIP } }, { name: "feature/persistent", protected: false, commit: { sha: NEW_TIP } }] };
            },
          },
          pulls: {
            list: async () => {
              calls.push("pulls:unexpected");
              return { data: [] };
            },
          },
        },
      },
    });
    expect(clean.pullRequests).toEqual([]);
    expect(calls).toEqual(["branches:p1"]);

    calls.length = 0;
    const targeted = await collectClosedPrCleanupInputs({
      owner: "williamacallahan",
      repo: "opencodex",
      sleep: async (ms) => { sleeps.push(ms); },
      github: {
        rest: {
          repos: {
            listBranches: async ({ page }: { page: number }) => {
              calls.push(`branches:p${page}`);
              return { headers: {}, data: [{ name: "codex/stale", protected: false, commit: { sha: OLD_TIP } }] };
            },
          },
          pulls: {
            list: async ({ state, head, page }: { state: string; head?: string; page: number }) => {
              calls.push(`pulls:${state}:${head ?? "*"}:p${page}`);
              if (state === "all" && attempt === 0) {
                attempt += 1;
                const err = new Error("rate limited") as Error & { status: number; response: { headers: Record<string, string> } };
                err.status = 429;
                err.response = { headers: { "retry-after": "1" } };
                throw err;
              }
              if (state === "open") return { headers: {}, data: [] };
              return {
                headers: {},
                data: [{
                  number: 42,
                  state: "closed",
                  merged_at: null,
                  closed_at: LONG_AGO,
                  head: { ref: "codex/stale", sha: OLD_TIP, repo: { id: 1 } },
                  base: { ref: "main", repo: { id: 1 } },
                }],
              };
            },
          },
        },
      },
    });
    expect(calls).toEqual([
      "branches:p1",
      "pulls:open:*:p1",
      "pulls:all:williamacallahan:codex/stale:p1",
      "pulls:all:williamacallahan:codex/stale:p1",
    ]);
    expect(sleeps).toEqual([1000]);
    expect(targeted.pullRequests).toHaveLength(1);

    // Raw non-rate-limit 403 rejects immediately without retrying.
    let raw403Calls = 0;
    await expect(withGitHubRetry(async () => {
      raw403Calls += 1;
      const err = new Error("forbidden") as Error & { status: number };
      err.status = 403;
      throw err;
    }, { sleep: async (ms) => { sleeps.push(ms); } })).rejects.toThrow("forbidden");
    expect(raw403Calls).toBe(1);
    expect(sleeps).toEqual([1000]);

    // Truncated pagination fails closed rather than planning deletions from partial listings.
    const fullBranchPage = Array.from({ length: 100 }, (_, i) => ({
      name: `codex/branch-${i}`,
      protected: false,
      commit: { sha: OLD_TIP },
    }));
    await expect(
      collectClosedPrCleanupInputs({
        owner: "williamacallahan",
        repo: "opencodex",
        maxPages: 1,
        sleep: async () => {},
        github: {
          rest: {
            repos: { listBranches: async () => ({
              headers: { link: '<https://api.github.com/example?page=2>; rel="next"' },
              data: fullBranchPage,
            }) },
            pulls: { list: async () => ({ headers: {}, data: [] }) },
          },
        },
      }),
    ).rejects.toThrow("branch listing exceeded maxPages (1); aborting fail-closed");
  });

  test("does not report a branch with a PR reopened after the open-base scan", async () => {
    const branch = "codex/reopened";
    const earlier = {
      number: 42,
      state: "closed",
      closed_at: LONG_AGO,
      head: { ref: branch, sha: OLD_TIP, repo: { id: 1 } },
      base: { ref: "dev", repo: { id: 1 } },
    };
    const reopened = { ...earlier, number: 43, state: "open", closed_at: null };
    const { branches, pullRequests } = await collectClosedPrCleanupInputs({
      owner: "owner",
      repo: "repo",
      github: { rest: {
        repos: { listBranches: async () => ({ headers: {}, data: [{ name: branch, commit: { sha: OLD_TIP } }] }) },
        pulls: { list: async ({ head, state }: { head?: string; state: string }) => ({
          headers: {},
          data: head === undefined ? [] : state === "all" ? [earlier, reopened] : [earlier],
        }) },
      } },
    });

    const result = plan(pullRequests, branches);
    expect(result.deletions).toEqual([]);
    expect(keepReason(result, branch)).toBe(KEEP_REASONS.OPEN);
  });

  test("rotates through disposable heads and plans only from complete per-head histories", async () => {
    const capped = "codex/capped";
    const ordinary = "codex/ordinary";
    const deferred = "ingw/deferred";
    const dayMs = 24 * 60 * 60 * 1000;
    const firstDay = NOW - NOW % (2 * dayMs);
    const closed = (ref: string, number: number) => ({
      number,
      state: "closed",
      merged_at: null,
      closed_at: LONG_AGO,
      head: { ref, sha: OLD_TIP, repo: { id: 1 } },
      base: { ref: "dev", repo: { id: 1 } },
    });
    const warnings: string[] = [];
    const collect = (now: number) => collectClosedPrCleanupInputs({
      owner: "owner",
      repo: "repo",
      now,
      maxHeadQueries: 2,
      core: { warning: (message) => warnings.push(message) },
      github: { rest: {
        repos: { listBranches: async () => ({
          headers: {},
          data: [deferred, capped, ordinary].map((name) => ({ name, commit: { sha: OLD_TIP } })),
        }) },
        pulls: { list: async ({ state, head, page }: { state: string; head?: string; page: number }) => {
          if (state === "open") return { headers: {}, data: [] };
          if (head === `owner:${ordinary}`) return { headers: {}, data: [closed(ordinary, 42)] };
          if (head === `owner:${deferred}`) return { headers: {}, data: [closed(deferred, 43)] };
          return {
            headers: { link: `<https://api.github.com/example?page=${page + 1}>; rel="next"` },
            data: Array.from({ length: 100 }, (_, i) => closed(head ? capped : "codex/unrelated", page * 100 + i)),
          };
        } },
      } },
    });

    const first = await collect(firstDay);
    expect(plan(first.pullRequests, first.branches).deletions).toEqual([{ branch: ordinary, pullRequests: [42] }]);
    expect(first.uncheckedCount).toBe(2);
    expect(warnings).toEqual([`pull-request listing for head ${capped} exceeded maxPages (10); aborting fail-closed`]);

    const next = await collect(firstDay + dayMs);
    expect(plan(next.pullRequests, next.branches).deletions).toEqual([{ branch: deferred, pullRequests: [43] }]);
  });
});
