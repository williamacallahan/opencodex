"use strict";

/**
 * Reports disposable branches left behind by pull requests closed without a
 * merge. GitHub's name-only REST delete cannot require the tip seen by the
 * planner, so the workflow only reads and reports eligibility.
 */

/** Branches that may never be deleted regardless of pull-request state. */
const PROTECTED_BRANCHES = Object.freeze(["main", "dev", "preview", "gh-pages"]);

/** Branch namespaces explicitly reserved for disposable pull-request work. */
const DISPOSABLE_BRANCH_PREFIXES = Object.freeze(["codex/", "ingw/"]);

/** Default grace period before a closed PR's head branch becomes eligible. */
const DEFAULT_GRACE_DAYS = 14;
const DEFAULT_MAX_PAGES = 100;
const DEFAULT_MAX_HEAD_QUERIES = 25;
const MAX_PAGES_PER_HEAD = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_DELAY_MS = 15_000;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function headerFrom(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const direct = headers[name] ?? headers[name.toLowerCase()];
  return direct !== undefined && direct !== null ? String(direct) : null;
}

function isRateLimitError(err) {
  const status = err && (err.status ?? (err.response && err.response.status));
  if (status === 429) return true;
  if (status !== 403) return false;
  const headers = err && (err.response && err.response.headers ? err.response.headers : err.headers);
  return (
    headerFrom(headers, "x-ratelimit-remaining") === "0" ||
    Boolean(headerFrom(headers, "retry-after")) ||
    /rate\s*limit/i.test(String(err && err.message ? err.message : ""))
  );
}

function rateLimitDelayMs(err, attempt, nowMs = Date.now()) {
  const headers = err && (err.response && err.response.headers ? err.response.headers : err.headers);
  const retryAfter = headerFrom(headers, "retry-after");
  let rawMs;
  if (retryAfter !== null) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec) && sec >= 0) {
      rawMs = sec * 1000;
    } else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed)) rawMs = Math.max(0, parsed - nowMs);
    }
  }
  if (rawMs === undefined && headerFrom(headers, "x-ratelimit-remaining") === "0") {
    const resetSec = Number(headerFrom(headers, "x-ratelimit-reset"));
    if (Number.isFinite(resetSec)) rawMs = Math.max(0, resetSec * 1000 - nowMs + 1000);
  }
  if (rawMs === undefined) rawMs = 1000 * Math.pow(2, attempt);
  return Math.max(250, Math.min(MAX_RATE_LIMIT_DELAY_MS, rawMs));
}

async function withGitHubRetry(fn, { sleep = defaultSleep, maxRetries = MAX_RATE_LIMIT_RETRIES } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt < maxRetries && isRateLimitError(err)) {
        await sleep(rateLimitDelayMs(err, attempt));
        continue;
      }
      throw err;
    }
  }
}

class PaginationLimitError extends Error {}

async function boundedListPages(fetchPage, { maxPages = DEFAULT_MAX_PAGES, sleep = defaultSleep, resource = "GitHub listing" } = {}) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const response = await withGitHubRetry(() => fetchPage(page), { sleep });
    if (!Array.isArray(response?.data) || !response.headers) {
      throw new Error(`${resource} returned no list or pagination metadata`);
    }
    items.push(...response.data);
    // GitHub omits rel="next" on the final page, even when that page is full.
    if (!/<[^>]+>\s*;\s*rel="next"/i.test(headerFrom(response.headers, "Link") ?? "")) return items;
  }
  throw new PaginationLimitError(`${resource} exceeded maxPages (${maxPages}); aborting fail-closed`);
}

function mapPullRequest(pr) {
  return {
    number: pr.number,
    state: String(pr.state || "").toUpperCase(),
    merged: Boolean(pr.merged_at),
    closedAt: pr.closed_at,
    headRefName: pr.head && pr.head.ref,
    // The tip this PR actually pointed at. Without it the planner cannot
    // tell a genuinely abandoned branch from a name someone reused, and
    // keeps the branch instead of deleting it.
    headRefOid: pr.head && pr.head.sha,
    baseRefName: pr.base && pr.base.ref,
    // A fork head lives in the contributor's repository. Comparing
    // repo ids (not names) keeps a same-name fork from looking local.
    isCrossRepository: !pr.head || !pr.head.repo || !pr.base || !pr.base.repo || pr.head.repo.id !== pr.base.repo.id,
  };
}

async function collectClosedPrCleanupInputs({
  github,
  owner,
  repo,
  core,
  now = Date.now(),
  maxPages = DEFAULT_MAX_PAGES,
  maxHeadQueries = DEFAULT_MAX_HEAD_QUERIES,
  sleep = defaultSleep,
}) {
  const rawBranches = await boundedListPages(
    (page) => github.rest.repos.listBranches({ owner, repo, per_page: 100, page }),
    { maxPages, sleep, resource: "branch listing" },
  );
  const disposableBranches = rawBranches.filter(
    (branch) =>
      !branch.protected &&
      !isProtectedBranch(branch.name) &&
      DISPOSABLE_BRANCH_PREFIXES.some((prefix) => branch.name.startsWith(prefix)),
  );
  if (disposableBranches.length === 0) {
    core?.info?.("No disposable candidate branches present; skipping pull request lookup.");
    return { branches: [], pullRequests: [], uncheckedCount: 0 };
  }

  const openPulls = await boundedListPages(
    (page) => github.rest.pulls.list({ owner, repo, state: "open", per_page: 100, page }),
    { maxPages, sleep, resource: "open pull-request listing" },
  );

  // Rotate daily rather than listing the entire history or checking the same heads every run.
  disposableBranches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const batchCount = Math.ceil(disposableBranches.length / maxHeadQueries);
  const batchStart = (Math.floor(now / DAY_MS) % batchCount) * maxHeadQueries;
  const branches = [];
  const pullRequests = openPulls.map(mapPullRequest);
  const closedByNumber = new Map();
  for (const branch of disposableBranches.slice(batchStart, batchStart + maxHeadQueries)) {
    try {
      // A PR reopened after the open-base scan would disappear from a closed-only head query.
      const headPulls = await boundedListPages(
        (page) => github.rest.pulls.list({ owner, repo, state: "all", head: `${owner}:${branch.name}`, per_page: 100, page }),
        { maxPages: MAX_PAGES_PER_HEAD, sleep, resource: `pull-request listing for head ${branch.name}` },
      );
      for (const pr of headPulls) {
        const observed = mapPullRequest(pr);
        // Preserve open observations from both reads, including any change of base.
        if (observed.state === "OPEN") pullRequests.push(observed);
        else closedByNumber.set(pr.number, observed);
      }
      branches.push({ name: branch.name, oid: branch.commit?.sha });
    } catch (err) {
      if (!(err instanceof PaginationLimitError)) throw err;
      core?.warning?.(err.message);
    }
  }
  pullRequests.push(...closedByNumber.values());

  return { branches, pullRequests, uncheckedCount: disposableBranches.length - branches.length };
}

function normalizeBranchName(value) {
  // Git permits non-ASCII whitespace in ref names, while String#trim removes
  // it. Preserve API-provided branch identity byte-for-byte so two distinct
  // refs cannot collapse into one deletion candidate.
  return typeof value === "string" ? value : "";
}

/**
 * A commit id, lowercased for comparison.
 *
 * The REST and GraphQL APIs are not consistent about case, and a full 40-character
 * sha compared case-sensitively against an abbreviated or upper-case one silently
 * reads as "different" - which here would mean "keep", so the failure direction is
 * safe, but it would make the guard useless rather than protective. Anything that
 * is not a plausible hex object id becomes null, i.e. unknown.
 */
function normalizeOid(value) {
  const text = String(value || "").trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(text) ? text : null;
}

function isProtectedBranch(name) {
  return PROTECTED_BRANCHES.includes(normalizeBranchName(name));
}

function toTimestamp(value) {
  if (!value) return null;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Reasons a candidate branch is kept. Exported so the workflow can log a
 * stable, greppable verdict per branch instead of a free-form sentence.
 */
const KEEP_REASONS = Object.freeze({
  PROTECTED: "protected-branch",
  MERGED: "pull-request-merged",
  OPEN: "open-pull-request",
  BASE_OF_OPEN: "base-of-open-pull-request",
  CROSS_REPOSITORY: "cross-repository-head",
  MISSING_CLOSED_AT: "missing-closed-at",
  WITHIN_GRACE: "within-grace-period",
  OUTSIDE_DISPOSABLE_NAMESPACE: "outside-disposable-namespace",
  MOVED_SINCE_CLOSE: "branch-moved-since-close",
  UNKNOWN_HEAD_SHA: "unknown-head-sha",
});

/**
 * Plan deletions for head branches of closed-unmerged pull requests.
 *
 * Every rule here is a safety rule, and each one exists because the opposite
 * behavior destroys work that is still referenced:
 *
 * - A branch is a candidate only when every observed pull request targeting
 *   this repository that uses it as a head is closed and unmerged. This does
 *   not account for pull requests targeting other repositories.
 * - A branch that is the base of an open pull request is kept. Deleting it
 *   closes the stacked child PR that targets it.
 * - Cross-repository (fork) heads are never touched: they live in the
 *   contributor's repository and this token has no business there.
 * - A grace period after `closed_at` leaves room to reopen a PR that was
 *   closed by mistake.
 * - Only branches under namespaces explicitly reserved for disposable pull-
 *   request work are eligible. Pull-request history alone must not authorize
 *   deletion of an unrelated persistent branch.
 * - Branch names are compared and emitted byte-for-byte. Normalizing Unicode
 *   whitespace can merge distinct valid refs and delete the wrong branch.
 * - The branch must still POINT AT a commit one of those closed pull requests
 *   had as its head. Matching by NAME alone deletes reused work: `codex/`-style
 *   names get picked up again all the time, and a branch recreated for new work
 *   inherits the closed history of every PR that ever used that name. The tip
 *   moved, so the branch is not the closed PR's branch any more - it only shares
 *   its label.
 * - A branch whose current tip cannot be determined is kept. An unknown tip is
 *   not evidence of an abandoned branch, and this job's mistakes are not
 *   recoverable.
 *
 * @param {object} input
 * @param {Array<object>} input.pullRequests Pull requests with
 *   `headRefName`, `headRefOid`, `baseRefName`, `state`, `merged`, `closedAt`,
 *   and `isCrossRepository`.
 * @param {Array<string|{name: string, oid?: string}>} input.branches Branches
 *   that currently exist. A bare string carries no tip, which is treated as an
 *   unknown tip and kept.
 * @param {number} [input.now] Current time in milliseconds.
 * @param {number} [input.graceDays] Days to wait after `closedAt`.
 * @returns {{ deletions: Array<{branch: string, pullRequests: number[]}>,
 *   keeps: Array<{branch: string, reason: string}> }}
 */
function planClosedPrBranchDeletions({
  pullRequests = [],
  branches = [],
  now = Date.now(),
  graceDays = DEFAULT_GRACE_DAYS,
}) {
  // Accepts both shapes so an older caller passing bare names still works - it
  // just gets the conservative answer, because a name without a tip cannot be
  // proven safe to delete.
  /** @type {Map<string, string|null>} */
  const existing = new Map();
  for (const entry of branches) {
    const name = normalizeBranchName(typeof entry === "string" ? entry : entry && entry.name);
    if (!name) continue;
    const oid = typeof entry === "string" ? null : normalizeOid(entry && entry.oid);
    existing.set(name, oid);
  }
  const graceMs = Math.max(0, Number(graceDays) || 0) * DAY_MS;

  /** @type {Map<string, object[]>} */
  const byHead = new Map();
  const openBases = new Set();

  for (const pr of pullRequests) {
    const head = normalizeBranchName(pr && pr.headRefName);
    if (head) {
      const list = byHead.get(head) || [];
      list.push(pr);
      byHead.set(head, list);
    }
    const isOpen = String(pr && pr.state).toUpperCase() === "OPEN";
    if (isOpen) {
      const base = normalizeBranchName(pr && pr.baseRefName);
      if (base) openBases.add(base);
    }
  }

  const deletions = [];
  const keeps = [];

  for (const branch of [...existing.keys()].sort()) {
    if (isProtectedBranch(branch)) {
      keeps.push({ branch, reason: KEEP_REASONS.PROTECTED });
      continue;
    }

    const related = byHead.get(branch) || [];
    if (related.length === 0) continue; // No PR ever used it; out of scope.

    if (related.some((pr) => pr && pr.isCrossRepository === true)) {
      keeps.push({ branch, reason: KEEP_REASONS.CROSS_REPOSITORY });
      continue;
    }
    if (related.some((pr) => pr && pr.merged === true)) {
      keeps.push({ branch, reason: KEEP_REASONS.MERGED });
      continue;
    }
    if (related.some((pr) => String(pr && pr.state).toUpperCase() === "OPEN")) {
      keeps.push({ branch, reason: KEEP_REASONS.OPEN });
      continue;
    }
    if (openBases.has(branch)) {
      keeps.push({ branch, reason: KEEP_REASONS.BASE_OF_OPEN });
      continue;
    }

    const closedTimestamps = related.map((pr) => toTimestamp(pr && pr.closedAt));
    if (closedTimestamps.some((ts) => ts === null)) {
      keeps.push({ branch, reason: KEEP_REASONS.MISSING_CLOSED_AT });
      continue;
    }
    const newestClosedAt = Math.max(...closedTimestamps);
    if (now - newestClosedAt < graceMs) {
      keeps.push({ branch, reason: KEEP_REASONS.WITHIN_GRACE });
      continue;
    }

    if (!DISPOSABLE_BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix))) {
      keeps.push({ branch, reason: KEEP_REASONS.OUTSIDE_DISPOSABLE_NAMESPACE });
      continue;
    }

    // The tip check, last because it is the most expensive claim to satisfy and
    // the cheaper rules above have already excluded most branches.
    //
    // A closed PR's head branch is only THIS branch if the branch still points at
    // a commit that PR had as its head. Without this, a name reused for new work
    // is deleted on the strength of an unrelated PR that happened to share the
    // label months earlier - and a deleted branch whose commits were never pushed
    // anywhere else is gone.
    const currentOid = existing.get(branch) || null;
    if (!currentOid) {
      keeps.push({ branch, reason: KEEP_REASONS.UNKNOWN_HEAD_SHA });
      continue;
    }
    const closedOids = new Set(
      related.map((pr) => normalizeOid(pr && pr.headRefOid)).filter(Boolean),
    );
    // An empty set means the API gave us no head SHA for any of them, which is the
    // unknown case again rather than a licence to delete.
    if (closedOids.size === 0) {
      keeps.push({ branch, reason: KEEP_REASONS.UNKNOWN_HEAD_SHA });
      continue;
    }
    if (!closedOids.has(currentOid)) {
      keeps.push({ branch, reason: KEEP_REASONS.MOVED_SINCE_CLOSE });
      continue;
    }

    deletions.push({
      branch,
      pullRequests: related
        .map((pr) => Number(pr && pr.number))
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b),
    });
  }

  return { deletions, keeps };
}

async function reportClosedPrBranches({ github, owner, repo, core }) {
  const scope = "Report only: no branches were deleted. The reads were made at different times and cover only pull requests targeting this repository. This report does not authorize removing any ref.";
  core.info(scope);
  const now = Date.now();
  const { branches, pullRequests, uncheckedCount } = await collectClosedPrCleanupInputs({ github, owner, repo, core, now });
  const { deletions, keeps } = planClosedPrBranchDeletions({ branches, pullRequests, now });

  const keepCounts = new Map();
  for (const { reason } of keeps) keepCounts.set(reason, (keepCounts.get(reason) || 0) + 1);
  for (const [reason, count] of [...keepCounts].sort()) core.info(`kept ${count} branch(es): ${reason}`);
  for (const { branch, pullRequests: numbers } of deletions) {
    core.info(`candidate for review at the observed tip: ${branch} (closed: ${numbers.map((n) => `#${n}`).join(", ")})`);
  }

  await core.summary
    .addHeading("Closed-PR branch report", 3)
    .addRaw(scope)
    .addRaw(` Candidates for review: ${deletions.length}. Ruled out: ${keeps.length}. Not fully checked: ${uncheckedCount}.`)
    .write();
}

module.exports = {
  DEFAULT_GRACE_DAYS,
  DISPOSABLE_BRANCH_PREFIXES,
  KEEP_REASONS,
  PROTECTED_BRANCHES,
  boundedListPages,
  collectClosedPrCleanupInputs,
  isProtectedBranch,
  planClosedPrBranchDeletions,
  reportClosedPrBranches,
  withGitHubRetry,
};
