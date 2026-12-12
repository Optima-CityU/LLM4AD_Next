<!-- Adapted from Maxine-1520/OpenAIR_proposal at 9649af2ff75aa00c161b9fddc98c1282ad31aa25; see ../ATTRIBUTION.md. -->

# Author-paced proposal workflow

This adapts the official pinned
[`write-proposal`](https://raw.githubusercontent.com/Maxine-1520/OpenAIR_proposal/9649af2ff75aa00c161b9fddc98c1282ad31aa25/skills/write-proposal/SKILL.md)
guidance to one main agent. Grouped methods support the conversation; optional
helpers analyze read-only material and return text, evidence and uncertainties.
Only the main agent integrates chapter, bibliography, state and log changes.
Helpers never write shared files, scratch reports or publication records.

## Sources and chapter order

Use the established project workspace root for new proposals. Do not add an
`output/` or `sections/` layer or require another path confirmation when the
workspace is already established. The canonical text consists of these files:

| Section | Root Markdown file | Grouped method |
| --- | --- | --- |
| S1 | `1-研究目的与意义.md` | Rationale and value |
| S2 | `2-国内外研究现状.md` | Literature and evidence |
| S3 | `3-应用前景与学术价值.md` | Rationale and value |
| S4 | `4-参考文献.md` | Literature and references |
| S5 | `5-研究基础与条件.md` | Foundation and feasibility |
| S6 | `6-研究目标与内容.md` | Objectives and key problems |
| S7 | `7-研究方法.md` | Methods and evaluation |
| S8 | `8-可行性分析.md` | Foundation and feasibility |
| S9 | `9-创新点与计划.md` | Innovation and work plan |

Save chapters as their work is undertaken; missing future chapters are not
completed work. Keep `proposal-state.json` and `proposal-log.json` beside them.
They record workflow context, not a second copy of the proposal. Do not
hand-maintain an aggregate `proposal.md` or a parallel Typst source.

Existing single-Markdown, sectioned Markdown or Typst projects retain their
source paths, format, bibliography and editing support. Read the actual sources
from workflow context before choosing a format. An absent state file is not
permission to create a competing nine-chapter document or migrate an old one.
Apply phase guidance to the corresponding existing passages without renaming,
splitting, deleting or converting files automatically. An author-requested
conversion is a separate scoped change.

## Official Phase 0–6 guidance

| Phase | Research work and useful result | Sections |
| --- | --- | --- |
| 0 — 前期准备 / 文献调研 | Reuse author materials, locate the research question, establish an evidence map and initial reference numbering. | S4 |
| 1 — 立项依据核心 | Develop the research landscape and purpose together; iterate S2 ↔ S1 and fill named evidence gaps. | S2, S1, S4 |
| 2 — 价值论证 | Connect application prospects and academic value to the established need, capabilities and beneficiaries. | S3, S4 |
| 3 — 研究方案纲领 | Define objectives, content and key problems; revisit S1/S2/S3 where the bounded design changes their argument. | S6; related S1–S3 |
| 4 — 研究方法 | Develop the technical route, formulation, evaluation and failure paths; reconcile references. | S7, S4 |
| 5 — 收尾 | Derive innovations, schedule and expected outcomes; substantiate feasibility and real research foundation. Independent read-only analysis may run in parallel. | S9, S8, S5 |
| 6 — 全文审查 | Review the actual whole document in the existing conversation; clarify author materials, obtain content-hash chapter acknowledgements, adapt the chosen template, compile/check and request explicit final approval. | S1–S9 |

These phases guide research, not frontend stage locks or backend save/export
gates. S4 remains a continuing evidence task; S5 can use confirmed facts whenever
available. Recommend useful dependencies without blocking an author's explicit
request for a particular chapter, iteration or different order. A local edit
does not restart all phases. Do not invent mandatory iteration counts, length,
venue, publication-count or percentage constraints from upstream examples.

## Matching the five visible milestones

| Author request | Phases in scope | Useful handoff |
| --- | --- | --- |
| 明确方向 / Direction | 0 | State the question, scope, known constraints and evidence to locate. Reuse existing materials. |
| 梳理依据 / Evidence | 1–2 | Link key claims to verified references, explain the remaining gap and value, and reconcile S1–S4. |
| 形成方案 / Plan | 3 | Connect objectives and key questions in S6 to the approach and how each will be tested. Separate tentative assumptions. |
| 完成草稿 / Draft | 4–5 | Check all nine chapters. Complete the authorized gaps in methods, resources, feasibility and plans. Keep missing facts explicit. |
| 审阅导出 / Review | 6 | Reuse current review marks and template settings. Show the checked proof before the separate author approval. |

A request to complete a milestone covers its grouped phases. Respect narrower
requests, such as a single paragraph or a comparison only. Use the author's
existing instruction when it already covers the next phase. Report progress
without asking for a second permission between Phases 1 and 2 or 4 and 5.
When a decision is needed, finish independent work first, then ask the related
questions together with a recommendation and its trade-offs. Pause for missing
facts that change the science or when the next work exceeds the agreed scope.
An explicit request to continue across milestones is valid within that scope.
Neither silence nor a tool result grants that instruction. Never infer chapter
review, diff acceptance, rendering or final approval from a request to draft.

## Durable state, author choices and recovery

Retain the upstream state fields when applicable: `output_path`, `created_at`,
`last_updated`, `project_info`, `current_phase`, `sections` and `ref_counter`.
`project_info` records known topic, field, program/level and duration without
making unknown values mandatory intake gates. Each S1–S9 record identifies its
actual `file`, `status`, `iteration`, `last_updated` and `notes`. Existing-format
projects record their real file/heading locations instead of new chapter files.
`ref_counter` tracks assigned reference numbers, never a literature target or
completion percentage. Preserve existing state fields and recorded evidence.

| Section status | Meaning |
| --- | --- |
| `not_started` | No work on this section has started. |
| `in_progress` | Work is underway; record an interrupted or unresolved save accurately. |
| `draft_done` | An initial draft is saved in its canonical source. |
| `revised` | A revision is saved; the author has not necessarily finalized it. |
| `finalized` | The author explicitly accepted this section as final at the recorded revision. |

Increment `iteration` for a saved draft/revision and update known timestamps.
Append the actual transition to `proposal-log.json` as part of the same save.
Record pending candidates separately; an unapplied diff is not a saved chapter. Keep `current_phase` at the current
phase while awaiting a real author decision. Reuse a prior explicit instruction
to continue within scope. Do not record a separate confirmation that never
happened. Draft readiness alone cannot grant permission. Phase 6 review does not automatically mark sections `finalized`.

Use existing context fields when available; otherwise the main agent can add
`author_context` and `phase_reviews` to this local state. For example, these are
extension fields, not a backend request schema:

```json
{
  "author_context": {
    "confirmed_facts": [],
    "decisions": [],
    "open_choices": []
  },
  "phase_reviews": {
    "0": {
      "status": "awaiting_author",
      "summary": "Initial evidence map saved; research scope remains open.",
      "options": ["Refine scope", "Continue to Phase 1 after choosing scope"],
      "author_choice": null,
      "source_revision": null
    }
  }
}
```

Use `awaiting_author` only for an actual open choice. Provide a short summary
and concrete option strings when useful. In the same save, append a ledger
event with the matching phase and unresolved `openQuestions`. On resolution,
record the selected answer, update the review status, and list only remaining
questions (use `[]` when none remain). A missing field does not clear questions.
Do not repeat a live native question in parallel or republish a resolved one.

Record each confirmed fact with its author/source locator. Record selected and
discarded routes, reasons, unresolved alternatives and the exact author message
or decision reference and source revision when available. Preserve confirmed
prior facts and choices across turns; do not repeatedly ask for supplied facts
or silently turn a hypothesis or open choice into a settled design. A later
author correction supersedes the earlier fact explicitly, with its provenance
retained. A phase confirmation records permission to advance, separately from
section finalization and the final confirmation permission card.

On resume, read fresh workflow/region context, state, both log paths (if present), and the actual existing
chapters or legacy sources. Compare their revisions and manual edits; current
author text and explicit author decisions take precedence over stale ledger
claims. If a save was interrupted, reconcile the files and publication response
before repairing state. Do not infer approval from file existence or a former
`draft_done`. Restore the pending author choice and show current progress with
next options. Keep previously confirmed facts without repeating intake. If an
edit affects a formerly finalized passage, expose that change for renewed
author review while retaining the earlier acceptance record. Reconcile manual
edit conflicts and pending candidates through the existing publication flow.

## References and final author action

For new chapters, use numbered in-text references such as `[1]`, `[2]` or a
continuous range `[1-3]`, matching entries in `4-参考文献.md`. Follow first
occurrence across chapter order S1–S9, excluding S4's own list. Phase 0 may start
with provisional numbers; reconcile all affected chapter markers together as
the argument develops, preserving source identity and manual annotations.
Verify authors, title, year, identifier and publication status. Use the official
conference/journal form where applicable (`[C]//` or `[J].`) without inventing a
venue or mislabelling a preprint. Every in-text number resolves to the correct
entry. Keep uncited research candidates identifiable as notes, not falsely
cited final references. Legacy BibTeX and existing keys remain supported; do not
force a new `references.bib` or copy its contents into a competing bibliography.
Evidence coverage follows research claims, without numeric literature quotas.

For requested Phase 6 work, follow
[the final review contract](proposal-final-review.md) in the existing left
Claude conversation. The right panel shows **章审阅 → 模板 → 排版确认**.
Start from fresh `get_proposal_finalization` context, read the complete chapters
and clarify consequential missing facts through native `AskUserQuestion` using
the current conversation's language preferences. The proposal's requested
writing language remains separate. Do not infer answers or fabricate author
materials. User UI chapter acknowledgements bind individual content hashes;
scientific edits require normal guarded publication and renewed marks for
changed chapters before rendering. Template-only changes retain unchanged
chapter acknowledgements.

The main assistant reads the actual selected template resources/API, writes a
derived adapter to
`/workspace/.research/drafts/typesetting/<source-id>/layout.typ` and calls
`render_final_document` with the current source ID/hash. Canonical Markdown is
read-only during adaptation; no second proposal body is authored. Show the
actual whole-PDF findings and preserve earlier outputs on failure. Use the
current conversation/profile rather than a hidden model job or another chat.

`confirm_final_document` ALWAYS requires its native user permission card for
the exact checked source/build. Phase confirmation, `draft_done`, saved source
or successful rendering cannot substitute for that approval. After it succeeds,
server finalization metadata records completion separately. Do not rewrite
`proposal-state.json` or `proposal-log.json`, or publish another source revision,
for post-confirmation bookkeeping. Complete permitted source/state/log saves
before the final render. Existing legacy documents retain their source format
and editing workflow without automatic migration.

## Writing log entries

Write only to `writing_log_path` from workflow context (the exact source-root
`proposal-log.json`). Read the saved file first. Start with
`{"schemaVersion": 1, "entries": []}` only if it is absent. Read any
`legacy_writing_log_path` (`proposal-log.md`) for recovery; keep its bytes and
evidence locators intact. Do not copy old Markdown entries into JSON or write to
both logs. If an existing JSON log is invalid, do not replace it with an empty
one; flag the problem and check the saved history.

Append records in order, leaving every existing record unchanged. Use
`checkpoint` for meaningful saves, `status_change` for actual transitions,
`author_decision` for an explicit author choice, and `recovery` for a substantive
recovery after reconciling saved sources. Each entry must have a unique nonblank
string `id`, one of those `kind` values, and a nonblank string `title`. `id`
identifies the event, not the logical step; use `stepId` only when it links to a
known `report_workflow_step` record. Optional `stepId`, `recordedAt`, `phase`,
`method`, `status` and `summary` must be nonblank strings when present.
Keep recorded time verbatim (ISO or recorded text); omit it when unknown.
Optional `affectedChapters`, `evidence` and `openQuestions` are arrays of strings.
Omit unknown fields rather than guessing, using null, or inventing placeholders.
Do not add undocumented keys or duplicate proposal text in the log.

```json
{
  "schemaVersion": 1,
  "entries": [
    {
      "id": "methods-checkpoint-01",
      "kind": "checkpoint",
      "title": "保存研究方法初稿",
      "recordedAt": "2026-09-14T14:20:00+08:00",
      "phase": "Phase 4",
      "method": "Methods and evaluation",
      "status": "draft_done",
      "affectedChapters": ["S7", "S4"],
      "summary": "Saved the evaluation plan and reconciled its citations.",
      "evidence": ["Author notes, evaluation discussion, paragraph 2"],
      "openQuestions": ["Confirm the primary evaluation metric with the author."]
    }
  ]
}
```

Publish the log with ordinary source/state changes using `publish_research_revision`.
Phase 6 layout/confirmation uses server finalization metadata; do not publish a
log-only completion revision after the final render or confirmation.
Batch meaningful events instead of publishing every live progress signal. An
unaccepted candidate is not saved timeline history; never log its contents as
accepted in a separate revision. If publication conflicts, take the current
saved ledger as the base, keep its ordered entries, and reconcile only the new
records before retrying. Neither a successful save nor a live step implies
phase approval or finalization.
