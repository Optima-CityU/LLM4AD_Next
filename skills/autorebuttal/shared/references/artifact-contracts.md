# Versioned research output contract

Read fresh `get_workflow_context` for `revision` and `publication_schemas`
before preparing an output. The artifact discriminator is `type`; its exact
allowed fields, defaults and nested types are exposed in those schemas. Publish through
`publish_research_revision(summary, idempotency_key, base_revision, artifact=...)`.
Keep the captured revision unchanged as the base; use a fresh key for changed
content, and reuse a key only for an exact retry. The platform detects file
changes. Do not guess discriminator names, field types or required metadata.

The publication envelope carries `summary`, `idempotency_key`, `base_revision`
and optional `artifact`. Put the author-facing summary in that envelope, not
inside a strict artifact variant.

## Requested outputs

One analysis-and-drafting request covers both incremental outputs in the
same conversation. Save a complete breakdown for each requested report,
then its replies as they become ready. Refresh workflow and region context
between saves. Resume missing items without overwriting unrelated work.

- `type="paper_metadata"` identifies the primary manuscript by its verified
  title and exact manifest `source_path`. Preserve author corrections.
- `type="review_analysis"` takes one platform `review_id`, the complete
  `concerns` array for that report, and an optional `reviewer_card`. Omission
  preserves its existing card. Use that reviewer's ID on each concern and
  keep the card's linked concern IDs within this list. Start `citations` on
  each concern with the exact review quote and relevant source passages.
- `type="rebuttal_entry"` takes one `entry`. Use the same stable entry ID
  when updating that answer. The reviewer must match the active paper. A
  response can address several of that reviewer's issues. Use `concern_ids: []`
  when no breakdown exists. Keep shared answers in the full `rebuttal`.
  Attach checked excerpts to `entry.citations` with an exact `claim` from
  the response. Point saves retain the last assembled text for comparison. Check
  `rendered.needs_assembly` before referring to it as current.
- `{"type":"reviewer_response","review_id":"<active report UUID>","opening":"<short opening>"}`
  assembles one reviewer on request. Check all its questions for coverage
  and all included replies for current author confirmation in
  `checked_region_ids`. A blank or missing answer, a stale check or an empty
  set cannot establish readiness. Other reports may remain unfinished.
  The server appends the confirmed bodies verbatim in order and records
  their revisions. Answers inherit evidence links. Do not send bodies,
  citations, approval flags or `rendered_text` on this artifact.
- `type="ac_summary"` takes the authors' `message` and optional `citations`
  with exact claims from that letter. It requires an explicit author
  request. Read `reviewer_responses` from current region
  context and verify `current: true` for every active review UUID. Draw on
  these versions only. Explain missing or stale responses and keep prior
  drafts available. Never issue a chair decision or submit a letter.
- `type="baseline"`: a useful saved analysis of the supplied paper/reviews, such as
  paper understanding, stable reviewer identities, concerns and reviewer-level
  reasoning. Use the current schema's supported fields; a baseline is not a
  required prerequisite for another output.
- `type="rebuttal"`: the current response and the few structured fields needed for its
  display and author actions, using the flat contract described below.

An artifact is optional when saving canonical files alone. Method reasoning is
not a requirement to publish separate intermediate analysis objects.

Use the [citation fields and examples](evidence-policy.md) for `review`,
`paper` and `supplement` sources. Keep citation and stance controls out of the
copyable text. The server derives match status and positions. Ambiguity or a
missing passage requires an honest qualification and allows drafting to continue.

## Flat rebuttal output

Use `type="rebuttal"` with the required agent-produced `rendered_text`. Its
flat optional response fields include `entries`, `global_response`,
`findings`, `open_placeholders` and the schema's `output_format`. The response
summary remains the publication call's `summary` argument. Include fields according to that schema and the actual
UI deliverable, without manufacturing unused metadata or nested method phases.
Entry/global-response subfields, evidence references, allowed enum values and
required fields come from the exact schema, not from a historical example.

The agent produces the canonical `rendered_text` itself. It must faithfully
represent the final reviewer entries and optional global response, including
intentional wording, language and unresolved placeholders. The backend persists
this response; it does not generate or paraphrase the submission.

Only the author controls original reviews. Keep them read-only in every
artifact. For new chat-pasted material, direct the author to **Add Review**.
Use platform-issued report UUIDs, stable concern IDs and original evidence
links. Refresh context after input changes. Quote only locatable original
text and mark other descriptions as assistant summaries.

## Author guidance and semantic review

`open_placeholders` identify specific author facts, measurements or decisions
still needed. Each should explain what is missing, why it matters and a practical
next step. `findings` contain useful advice, not internal schema/UUID validation
logs. Never present unresolved measurements or planned experiments as complete.

For a complete response, check concern coverage without duplicate answers,
reviewer identity, shared-response consistency and evidence integrity. For a
scoped edit, review only its requested scope while preserving unrelated author
text. These are Skill-level research checks, not backend scientific gates.

Inspect publication results: a candidate or `requires_author_approval` awaits
author acceptance and is not an applied canonical revision. On source conflict,
compare base, proposed response and current author edits before preparing a new
revision. Preserve prior artifacts, raw review originals and output history.
Saving a draft never confirms it. Only the author can confirm or revoke
replies, accept candidate changes or submit text.
Scoped author requests keep their own `read_region_request` /
`propose_region_change` approval flow rather than whole-output publication.
