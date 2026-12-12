import assert from "node:assert/strict"
import { test } from "node:test"
import type { ProposalRenderRevision } from "../src/lib/proposalDocument.ts"
import {
  type ProposalRenderAttempt,
  type ProposalRenderResult,
  proposalRenderBuildMatches,
  proposalRenderErrorKind,
  proposalRenderExportAllowed,
  proposalRenderPollInterval,
  proposalRenderRecovery,
  proposalRenderSourceMatches,
} from "../src/lib/proposalRender.ts"

const revision: ProposalRenderRevision = {
  sourceVersionId: "source-a",
  sourceHash: "source-hash-a",
  entryPaths: ["purpose.md", "methods.md"],
}

test("proposal render: checked layout candidate needs explicit confirmation everywhere", () => {
  const candidate = result({ confirmation_required: true, confirmed: false })
  assert.equal(proposalRenderExportAllowed(candidate), false)
  assert.equal(
    proposalRenderExportAllowed({ ...candidate, confirmed: true }),
    true,
  )
  assert.equal(proposalRenderExportAllowed(result()), true)
  assert.equal(
    proposalRenderExportAllowed(result({ status: "failed", confirmed: true })),
    false,
  )
})

function result(
  fields: Partial<ProposalRenderResult> = {},
): ProposalRenderResult {
  return {
    status: "ready",
    source_version_id: revision.sourceVersionId,
    source_hash: revision.sourceHash,
    entry_path: revision.entryPaths[0],
    entry_paths: [...revision.entryPaths],
    build_id: "current-build",
    expected_build_id: "current-build",
    is_current_build: true,
    pdf_url: "/owned/current-build.pdf",
    diagnostics: [],
    ...fields,
  }
}

function pending(
  fields: Partial<ProposalRenderAttempt> = {},
): ProposalRenderAttempt {
  return {
    workspaceId: "workspace-a",
    revision,
    expectedBuildId: "current-build",
    phase: "rendering",
    ...fields,
  }
}

test("proposal render: exact current GET evidence can settle a pending build without POST completion metadata", () => {
  const ready = result()
  assert.deepEqual(
    proposalRenderRecovery(pending(), "workspace-a", revision, ready),
    { phase: "ready", errorKind: null, result: ready },
  )
  assert.equal(
    proposalRenderBuildMatches(ready, revision, "current-build"),
    true,
  )
})

test("proposal render: a freshly read old ready artifact cannot complete a newer renderer fingerprint", () => {
  const old = result({ build_id: "old-build", is_current_build: false })
  assert.equal(proposalRenderSourceMatches(old, revision), true)
  assert.equal(
    proposalRenderBuildMatches(old, revision, "current-build"),
    false,
  )
  assert.equal(
    proposalRenderRecovery(pending(), "workspace-a", revision, old),
    null,
  )
})

test("proposal render: inconsistent or absent build provenance is readable but cannot prove current export eligibility", () => {
  for (const evidence of [
    result({ build_id: "old-build", is_current_build: true }),
    result({ build_id: null }),
    result({ expected_build_id: null }),
    result({ is_current_build: null }),
    result({ build_id: "", expected_build_id: "" }),
    result({
      build_id: undefined,
      expected_build_id: undefined,
      is_current_build: undefined,
    }),
  ]) {
    assert.equal(proposalRenderSourceMatches(evidence, revision), true)
    assert.equal(proposalRenderBuildMatches(evidence, revision), false)
    assert.equal(
      proposalRenderRecovery(pending(), "workspace-a", revision, evidence),
      null,
    )
  }
})

test("proposal render: workspace, source, source hash and ordered input ownership all bind recovery", () => {
  const ready = result()
  assert.equal(
    proposalRenderRecovery(pending(), "workspace-b", revision, ready),
    null,
  )
  for (const next of [
    { ...revision, sourceVersionId: "source-b" },
    { ...revision, sourceHash: "source-hash-b" },
    { ...revision, entryPaths: ["methods.md", "purpose.md"] },
  ]) {
    assert.equal(
      proposalRenderRecovery(pending(), "workspace-a", next, ready),
      null,
    )
    assert.equal(proposalRenderBuildMatches(ready, next), false)
  }
})

test("proposal render: the declared first input must agree with its ordered inputs", () => {
  const changed = result({ entry_path: "methods.md" })
  assert.equal(proposalRenderSourceMatches(changed, revision), false)
  assert.equal(
    proposalRenderRecovery(pending(), "workspace-a", revision, changed),
    null,
  )
  assert.equal(
    proposalRenderSourceMatches(result(), { ...revision, entryPaths: [] }),
    false,
  )
})

test("proposal render: legacy single-input manifests retain exact source identity without inventing a current build", () => {
  const single = { ...revision, entryPaths: ["proposal.typ"] }
  const legacy = result({
    entry_path: "proposal.typ",
    entry_paths: [],
    build_id: null,
    expected_build_id: null,
    is_current_build: null,
  })
  assert.equal(proposalRenderSourceMatches(legacy, single), true)
  assert.equal(proposalRenderBuildMatches(legacy, single), false)
})

test("proposal render: verified cached builds may recover identical inputs but cannot cross an explicitly pinned build", () => {
  const ready = result()
  assert.equal(
    proposalRenderRecovery(
      pending({ expectedBuildId: null }),
      "workspace-a",
      revision,
      ready,
    )?.phase,
    "ready",
  )
  assert.equal(
    proposalRenderRecovery(
      pending({ expectedBuildId: "newer-build" }),
      "workspace-a",
      revision,
      ready,
    ),
    null,
  )
})

test("proposal render: validation and retired attempts cannot be completed by unrelated cached evidence", () => {
  for (const phase of [
    "validating",
    "ready",
    "failed",
    "conflict",
    "idle",
  ] as const)
    assert.equal(
      proposalRenderRecovery(
        pending({ phase }),
        "workspace-a",
        revision,
        result(),
      ),
      null,
    )
})

test("proposal render: exact current failure evidence settles polling and retains compiler diagnostics", () => {
  const failed = result({
    status: "failed",
    pdf_url: null,
    diagnostics: [
      {
        message: "Unknown variable",
        path: "styles/proposal.typ",
        line: 18,
        severity: "error",
      },
    ],
  })
  const recovery = proposalRenderRecovery(
    pending(),
    "workspace-a",
    revision,
    failed,
  )
  assert.deepEqual(recovery, {
    phase: "failed",
    errorKind: "render_failed",
    result: failed,
  })
  assert.equal(recovery?.result.diagnostics, failed.diagnostics)
  assert.equal(
    proposalRenderPollInterval(
      { ...pending(), phase: recovery!.phase },
      "workspace-a",
      revision,
    ),
    false,
  )
})

test("proposal render: historical failures do not fail a newer pending build", () => {
  const old = result({
    status: "failed",
    build_id: "old-build",
    is_current_build: false,
  })
  assert.equal(
    proposalRenderRecovery(pending(), "workspace-a", revision, old),
    null,
  )
  assert.equal(
    proposalRenderPollInterval(pending(), "workspace-a", revision),
    5000,
  )
})

test("proposal render: idle, terminal and foreign operations never cause fixed polling", () => {
  assert.equal(proposalRenderPollInterval(null, "workspace-a", revision), false)
  for (const phase of [
    "idle",
    "validating",
    "ready",
    "failed",
    "conflict",
  ] as const)
    assert.equal(
      proposalRenderPollInterval(pending({ phase }), "workspace-a", revision),
      false,
    )
  assert.equal(
    proposalRenderPollInterval(pending(), "workspace-b", revision),
    false,
  )
  assert.equal(
    proposalRenderPollInterval(pending(), "workspace-a", {
      ...revision,
      sourceHash: "changed",
    }),
    false,
  )
})

test("proposal render: structured conflicts remain distinct from network and result-load failures", () => {
  assert.equal(
    proposalRenderErrorKind(new Error("Source save failed"), "validating"),
    "source_failed",
  )
  assert.equal(
    proposalRenderErrorKind({ status: 500 }, "validating"),
    "source_failed",
  )
  assert.equal(
    proposalRenderErrorKind({ status: 409 }, "rendering"),
    "conflict",
  )
  assert.equal(
    proposalRenderErrorKind({ errorKind: "conflict" }, "validating"),
    "conflict",
  )
  assert.equal(
    proposalRenderErrorKind(new TypeError("Failed to fetch"), "rendering"),
    "network",
  )
  assert.equal(
    proposalRenderErrorKind({ status: 503 }, "loading"),
    "load_failed",
  )
  assert.equal(
    proposalRenderErrorKind(
      new Error("HTTP 409 quoted in arbitrary text"),
      "loading",
    ),
    "load_failed",
  )
})
