const API_ROOT = "https://api.github.com";
const LOCAL_WORKFLOW_PREFIX = ".github/workflows/";
const DEFAULT_MAX_DELETIONS = 500;
const DEFAULT_MAX_PAGES = 100;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_DELAY_MS = 15_000;
const MAX_ETAG_CACHE_ENTRIES = 500;
const SAFE_ETAG = /^(?:W\/)?"[^"\r\n]{1,512}"$/;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRateLimitedResponse(status, headers) {
  if (status === 429) return true;
  if (status !== 403) return false;
  return headers?.get?.("x-ratelimit-remaining") === "0" || Boolean(headers?.get?.("retry-after"));
}

function rateLimitDelayMs(headers, attempt, nowMs = Date.now()) {
  const retryAfter = headers?.get?.("retry-after");
  let rawMs;
  if (retryAfter !== null && retryAfter !== undefined) {
    const sec = Number(retryAfter);
    if (Number.isFinite(sec) && sec >= 0) rawMs = sec * 1000;
    else {
      const parsed = Date.parse(retryAfter);
      if (Number.isFinite(parsed)) rawMs = Math.max(0, parsed - nowMs);
    }
  }
  if (rawMs === undefined && headers?.get?.("x-ratelimit-remaining") === "0") {
    const resetSec = Number(headers?.get?.("x-ratelimit-reset"));
    if (Number.isFinite(resetSec)) rawMs = Math.max(0, resetSec * 1000 - nowMs + 1000);
  }
  if (rawMs === undefined) rawMs = 1000 * Math.pow(2, attempt);
  return Math.max(250, Math.min(MAX_RATE_LIMIT_DELAY_MS, rawMs));
}

function setBoundedCacheEntry(cache, key, value) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_ETAG_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function parseRepository(repository) {
  if (typeof repository !== "string") {
    throw new Error("GITHUB_REPOSITORY is required");
  }
  const [owner, repo, ...rest] = repository.split("/");
  if (!owner || !repo || rest.length > 0) {
    throw new Error(`GITHUB_REPOSITORY must be owner/repo, got ${JSON.stringify(repository)}`);
  }
  return { owner, repo };
}

class GitHubHttpError extends Error {
  constructor(status, method, path, body) {
    const detail = body.trim();
    super(`${method} ${path} failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "GitHubHttpError";
    this.status = status;
  }
}

function httpError(status, method, path, body) {
  return new GitHubHttpError(status, method, path, body);
}

export function createGitHubClient({
  token,
  fetchImpl = fetch,
  apiRoot = API_ROOT,
  sleep = defaultSleep,
  maxRetries = MAX_RATE_LIMIT_RETRIES,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const etagCache = new Map();

  async function request(path, init = {}) {
    const method = init.method ?? "GET";
    const cacheableGet = method === "GET" && !init.body;
    for (let attempt = 0; ; attempt += 1) {
      const cached = cacheableGet ? etagCache.get(path) : undefined;
      const reqHeaders = { ...headers, ...(init.headers ?? {}) };
      if (cached) reqHeaders["If-None-Match"] = cached.etag;
      const response = await fetchImpl(`${apiRoot}${path}`, {
        ...init,
        headers: reqHeaders,
      });

      if (response.status === 304 && cached) {
        const refreshed = response.headers?.get?.("etag");
        if (refreshed && SAFE_ETAG.test(refreshed)) cached.etag = refreshed;
        return cached.data;
      }
      if (!response.ok) {
        if (attempt < maxRetries && isRateLimitedResponse(response.status, response.headers)) {
          await sleep(rateLimitDelayMs(response.headers, attempt));
          continue;
        }
        throw httpError(response.status, method, path, await response.text());
      }

      if (response.status === 204) return undefined;
      const data = await response.json();
      const etag = cacheableGet ? response.headers?.get?.("etag") : null;
      if (cacheableGet && etag && SAFE_ETAG.test(etag)) {
        setBoundedCacheEntry(etagCache, path, { etag, data });
      }
      return data;
    }
  }

  async function exists(path) {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchImpl(`${apiRoot}${path}`, { headers });
      if (response.status === 404) return false;
      if (!response.ok) {
        if (attempt < maxRetries && isRateLimitedResponse(response.status, response.headers)) {
          await sleep(rateLimitDelayMs(response.headers, attempt));
          continue;
        }
        throw httpError(response.status, "GET", path, await response.text());
      }
      return true;
    }
  }

  async function paginate(path, key, pageLimit = maxPages) {
    const all = [];
    for (let page = 1; page <= pageLimit; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const data = await request(`${path}${separator}per_page=100&page=${page}`);
      const items = data?.[key];
      if (!Array.isArray(items)) {
        throw new Error(`GET ${path} did not return an array at ${key}`);
      }
      all.push(...items);
      if (items.length < 100) return all;
    }
    throw new Error(`GET ${path} exceeded pagination limit of ${pageLimit} pages`);
  }

  return { request, exists, paginate };
}

async function workflowExistsOnLiveHeadBranch({ client, owner, repo, defaultBranch, workflow, runs, log }) {
  const heads = new Map();
  for (const run of runs) {
    const fullName = run.head_repository?.full_name;
    const branch = run.head_branch;
    if (typeof fullName !== "string" || typeof branch !== "string" || !branch) continue;
    if (fullName === `${owner}/${repo}` && branch === defaultBranch) continue;
    heads.set(`${fullName}\0${branch}`, { fullName, branch });
  }

  for (const { fullName, branch } of heads.values()) {
    const [headOwner, headRepo, ...rest] = fullName.split("/");
    if (!headOwner || !headRepo || rest.length > 0) {
      throw new Error(`Workflow run returned invalid head_repository.full_name: ${JSON.stringify(fullName)}`);
    }

    const exists = await client.exists(
      `/repos/${encodeURIComponent(headOwner)}/${encodeURIComponent(headRepo)}`
      + `/contents/${encodePath(workflow.path)}?ref=${encodeURIComponent(branch)}`,
    );
    if (exists) {
      log(`Preserving ${workflow.name} (${workflow.path}): branch ${fullName}:${branch} still contains it.`);
      return true;
    }
  }

  return false;
}

export async function cleanupOrphanedWorkflowRuns({
  token,
  repository,
  fetchImpl = fetch,
  apiRoot = API_ROOT,
  maxDeletions = DEFAULT_MAX_DELETIONS,
  maxPages = DEFAULT_MAX_PAGES,
  sleep = defaultSleep,
  log = console.log,
}) {
  if (!token) throw new Error("GITHUB_TOKEN is required");
  if (!Number.isInteger(maxDeletions) || maxDeletions < 1) {
    throw new Error(`maxDeletions must be a positive integer, got ${maxDeletions}`);
  }

  const { owner, repo } = parseRepository(repository);
  const client = createGitHubClient({ token, fetchImpl, apiRoot, maxPages, sleep });

  const repositoryData = await client.request(`/repos/${owner}/${repo}`);
  const defaultBranch = repositoryData.default_branch;
  if (!defaultBranch) throw new Error("Repository response did not include default_branch");

  const defaultWorkflowEntries = await client.request(
    `/repos/${owner}/${repo}/contents/.github/workflows?ref=${encodeURIComponent(defaultBranch)}`,
  );
  if (!Array.isArray(defaultWorkflowEntries)) {
    throw new Error("Default branch .github/workflows response was not a directory listing");
  }

  const activePaths = new Set(
    defaultWorkflowEntries
      .filter(entry => entry?.type === "file" && typeof entry.path === "string")
      .map(entry => entry.path),
  );

  const workflows = await client.paginate(`/repos/${owner}/${repo}/actions/workflows`, "workflows");
  const candidates = workflows.filter(workflow =>
    typeof workflow?.path === "string"
    && workflow.path.startsWith(LOCAL_WORKFLOW_PREFIX)
    && !activePaths.has(workflow.path),
  );

  log(
    `Found ${workflows.length} workflow records, ${activePaths.size} active default-branch workflow files, `
    + `and ${candidates.length} orphan candidates.`,
  );

  // Preflight every candidate before the first destructive call. If any read or
  // head-branch lookup fails, the run stops without deleting anything based on an
  // incomplete view of repository state.
  const cleanupPlans = [];
  for (const workflow of candidates) {
    const runs = await client.paginate(
      `/repos/${owner}/${repo}/actions/workflows/${workflow.id}/runs`,
      "workflow_runs",
    );

    const inProgress = runs.filter(run => run.status !== "completed");
    if (inProgress.length > 0) {
      log(`Preserving ${workflow.name} (${workflow.path}): ${inProgress.length} run(s) are not completed.`);
      continue;
    }

    if (await workflowExistsOnLiveHeadBranch({
      client,
      owner,
      repo,
      defaultBranch,
      workflow,
      runs,
      log,
    })) {
      continue;
    }

    cleanupPlans.push({ workflow, runs });
  }

  // Prefer clearing small workflow histories first so the sidebar loses as many
  // orphan workflow identities as possible when the per-run safety cap is hit.
  cleanupPlans.sort((a, b) => a.runs.length - b.runs.length || a.workflow.id - b.workflow.id);

  const plannedRuns = cleanupPlans.reduce((sum, plan) => sum + plan.runs.length, 0);
  log(`Preflight approved ${cleanupPlans.length} orphan workflow(s) containing ${plannedRuns} run(s).`);

  let deletedRuns = 0;
  let capped = false;
  const failures = [];

  outer: for (const { workflow, runs } of cleanupPlans) {
    for (const run of runs) {
      if (deletedRuns >= maxDeletions) {
        capped = true;
        break outer;
      }

      try {
        await client.request(`/repos/${owner}/${repo}/actions/runs/${run.id}`, { method: "DELETE" });
        deletedRuns += 1;
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 404) {
          log(`Run ${run.id} for ${workflow.name} disappeared before deletion; continuing.`);
          continue;
        }
        failures.push(`${workflow.name} run ${run.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (capped) {
    log(`Stopped after ${maxDeletions} deletions; remaining approved runs will be handled by the next daily run.`);
  }

  if (failures.length > 0) {
    throw new Error(`Failed to delete ${failures.length} workflow run(s):\n${failures.join("\n")}`);
  }

  const summary = {
    totalWorkflowRecords: workflows.length,
    activeWorkflowFiles: activePaths.size,
    orphanCandidates: candidates.length,
    approvedWorkflows: cleanupPlans.length,
    plannedRuns,
    deletedRuns,
    capped,
  };
  log(`Cleanup complete: ${JSON.stringify(summary)}`);
  return summary;
}

if (import.meta.main) {
  await cleanupOrphanedWorkflowRuns({
    token: process.env.GITHUB_TOKEN,
    repository: process.env.GITHUB_REPOSITORY,
  });
}
