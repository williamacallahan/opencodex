"use strict";

const FULL_SHA = /^[0-9a-f]{40}$/;

// The trusted release workflow revision is the repository default branch, which the
// caller passes in from `github.event.repository.default_branch`; it is never assumed.
function validateReleaseDispatch({ eventName, ref, defaultBranch, sourceSha, workflowSha, expectedSha, actualSha }) {
  if (eventName !== "workflow_dispatch") {
    return `Release must be triggered by workflow_dispatch; got ${eventName || "(empty)"}.`;
  }
  if (typeof defaultBranch !== "string" || defaultBranch === "") {
    return "Release requires the repository default branch name.";
  }
  if (ref !== `refs/heads/${defaultBranch}`) {
    return `Release must run from the default branch (${defaultBranch}); got ${ref || "(empty)"}.`;
  }
  // Accept the old parameter names while callers migrate; the source is independently
  // validated by release-evidence, not compared with the workflow revision.
  const source = sourceSha ?? expectedSha ?? "";
  const workflow = workflowSha ?? actualSha ?? "";
  if (source && !FULL_SHA.test(source)) return "source-sha must be a full 40-character commit SHA.";
  if (!FULL_SHA.test(workflow)) return "workflow SHA must be a full 40-character commit SHA.";
  return null;
}

module.exports = { validateReleaseDispatch };
