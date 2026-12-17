<!-- Adapted from Maxine-1520/OpenAIR_proposal; see ../ATTRIBUTION.md. -->

# Proposal assembly and integrated review

Read [the full-proposal review guide](../proposal-final-review/references/full-proposal-review.md)
when reviewing the assembled argument or preparing a deliverable.

For Phase 6, first obtain fresh `get_proposal_finalization` context, then read
the actual S1–S9 files in canonical order in the existing left Claude conversation.
Read state/log and author requirements for recovery; for legacy projects review
their existing sources without migration. Check citation numbers against S4 (or the existing bibliography),
terminology, notation, figures and unresolved questions. Use the
[author-paced phases](author-paced-workflow.md) as conversational guidance,
without changing the normal author-paced phases. The final-stage right panel
has three explicit steps: **章审阅 → 模板 → 排版确认**.

Trace the argument from context and evidence through the limitation, purpose,
objectives, research questions, method, evaluation and expected outcomes, and
back from outcomes through the plan to the evidence-based need. Identify broken
links, unsupported expansion, contradictions and duplicated responsibilities.

Make requested targeted corrections through the main agent, including related
passages when necessary for consistency. Preserve author facts and explain
consequential changes; do not return the author to a mandatory owning stage.
Describe findings with exact Markdown locations, their effects and concrete
next actions. Separate evidence, logic, method, citation and editorial issues.

Clarify concrete missing materials with native `AskUserQuestion`, reusing the
current conversation's facts and language preferences. Replace vague “需要决定”
with the exact question, affected passage and available options; never assume
approval or fabricate author credentials, research results or resources. The
author's UI chapter acknowledgements bind each chapter's content hash. Reading
a file or receiving a question answer does not create those acknowledgements.

Use the applied template and `resolved_template.parameters.layout_language`
from the current revision. Only ask if the selection is unresolved. The renderer
applies Chinese (`zh`) or English (`en`) typography after the adapter. An absent
or null value preserves the template default. Keep authored language and labels
intact. A change in typography needs a new proof, not renewed review of unchanged
chapters. Inspect the saved resources and preserve authored labels. The
renderer applies the full template, title and reference styling. Avoid a
second cover or a `#show: render-document.with(...)` rule. Write only local
Typst presentation rules to
`/workspace/.research/drafts/typesetting/<source-id>/layout.typ`; canonical
Markdown is read-only during layout. Call
`render_final_document(source_version_id, expected_source_hash, adapter_path,
layout_plan=...)` using fresh context and only the optional plan exposed by the
tool. Omit the optional layout plan for ordinary adjustments so the saved
template controls the sizes of body text, headings, references and tables.
For the Chinese research-document v2 style, use the default 12 pt body with
approximately 20 pt baseline spacing. For a requested 22 pt baseline use
`#set par(leading: 13.25pt, spacing: 16.5pt)` in the adapter. Typst leading
adds space between lines and is smaller than the resulting baseline distance.
Keep venue, English and customized typography specific to the chosen source.
Show all-page findings and make bounded, targeted adapter repairs.
If the renderer separates working notes from the formal references, show
the retained count and ask the author to check this scope in the PDF.
Leave the saved notes and review records untouched.

Use `confirm_final_document` only for the exact checked source/build shown to
the author, always through its native user permission card. The server records
approved completion separately: do not modify proposal state/log or publish a
new source for bookkeeping after confirmation. If scientific text must change,
publish the user-requested correction before a new render and renew only the
changed chapter acknowledgements. Preserve earlier PDFs and source history on
failure or rejection. See the full guide for tool contracts and stop conditions.
