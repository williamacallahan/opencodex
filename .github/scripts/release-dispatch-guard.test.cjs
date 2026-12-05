"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { validateReleaseDispatch } = require("./release-dispatch-guard.cjs");

const SOURCE_SHA = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW_SHA = "89abcdef0123456789abcdef0123456789abcdef";

function validate(overrides = {}) {
  return validateReleaseDispatch({
    eventName: "workflow_dispatch",
    ref: "refs/heads/main",
    defaultBranch: "main",
    sourceSha: SOURCE_SHA,
    workflowSha: WORKFLOW_SHA,
    ...overrides,
  });
}

describe("release dispatch guard", () => {
  it("accepts a source distinct from the trusted workflow revision", () => {
    assert.notEqual(SOURCE_SHA, WORKFLOW_SHA);
    assert.equal(validate(), null);
  });

  it("allows an omitted source for subsequent evidence resolution", () => {
    assert.equal(validate({ sourceSha: "" }), null);
  });

  it("rejects non-dispatch events", () => {
    for (const eventName of ["push", "pull_request", "", undefined]) {
      assert.match(validate({ eventName }), /must be triggered by workflow_dispatch/);
    }
  });

  it("rejects every ref other than the default branch", () => {
    for (const ref of ["refs/heads/dev", "refs/heads/preview", "refs/heads/feature", "refs/heads/main2", "refs/tags/main", "main", "", undefined]) {
      assert.match(validate({ ref }), /must run from the default branch \(main\)/);
    }
  });

  it("follows the default branch it is given and never assumes a name", () => {
    assert.equal(validate({ ref: "refs/heads/trunk", defaultBranch: "trunk" }), null);
    assert.match(validate({ ref: "refs/heads/main", defaultBranch: "trunk" }), /must run from the default branch \(trunk\)/);
  });

  it("fails closed without a default branch name", () => {
    for (const defaultBranch of ["", undefined, null]) {
      assert.match(validate({ ref: "refs/heads/", defaultBranch }), /requires the repository default branch name/);
    }
  });

  it("rejects malformed nonempty source SHAs", () => {
    for (const sourceSha of ["0123456", "A".repeat(40), "g".repeat(40), "a".repeat(41), ` ${SOURCE_SHA}`]) {
      assert.match(validate({ sourceSha }), /source-sha must be a full 40-character commit SHA/);
    }
  });

  it("requires a valid full workflow SHA even when source is omitted", () => {
    for (const workflowSha of ["", undefined, "0123456", "A".repeat(40), "g".repeat(40), "a".repeat(41)]) {
      assert.match(validate({ sourceSha: "", workflowSha }), /workflow SHA must be a full 40-character commit SHA/);
    }
  });
});
