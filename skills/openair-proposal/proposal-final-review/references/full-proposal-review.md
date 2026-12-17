# Full Proposal Assembly and Review Method

Review the ordered chapters (or legacy document) as a coherent argument in
Phase 6 of the [author-paced workflow](../../references/author-paced-workflow.md).
The main agent may make requested corrections across related passages while
preserving author facts, decisions, citations and source revision integrity.
Method responsibilities are conceptual, not stage ownership or restrictions on
document files.

## 1. Check the actual document structure

Verify that the selected document:

- contains the sections and metadata actually required by the author or verified rules;
- uses S1–S9 as the canonical new-project chapters without a duplicate aggregate,
  or preserves a legacy project's actual files and format;
- resolves numbered citations against S4, or legacy keys against their bibliography;
- preserves labels, cross-references, figures, tables, equations and assets;
- has a clear canonical chapter order (or legacy entry) for the platform's
  compiler invoked by the existing conversation during requested finalization.

Use official Phase 0–6 as conversational guidance, within the author’s agreed
scope. Reuse earlier decisions across grouped phases. Do not turn it into mandatory frontend stages or an invented
template, and do not migrate existing documents automatically.

## 2. Audit the central argument

Trace the proposal in both directions:

`context -> evidence -> limitation -> purpose -> objective -> key problem -> method -> evaluation -> expected outcome`

and:

`expected outcome -> milestone -> method -> work package -> objective -> evidence-based need`

Flag broken links, unsupported expansion, duplicated responsibility and
contradictions. Apply requested targeted corrections or explain the exact
remaining issue and its consequence; do not require switching to an owning stage.

## 3. Run cross-section checks

| Relationship | Relevant consistency |
| --- | --- |
| shared context and all sections | confirmed requirements, decisions, facts and unresolved matters |
| literature and rationale | evidence supports the limitation and necessity |
| rationale and objectives | objectives answer the purpose without scope drift |
| objectives and methods | each relevant objective/problem has a method and evidence path |
| methods and feasibility | resources, assumptions, risks and fallbacks are credible |
| methods and plan | milestones follow technical dependencies |
| literature and innovation | novelty language respects known prior work |
| plan and outcomes | outputs are scheduled, observable and proportionate |

Use the relationships relevant to the request rather than a mandatory form.

## 4. Verify references and technical consistency

- Numbered in-text references match S4 and first-occurrence order across the
  chapters, or legacy citation keys resolve in the selected bibliography.
- Bibliography items are used or intentionally retained for a stated reason.
- Factual claims are supported by the cited material.
- Symbols, abbreviations, terminology, units and names remain consistent.
- Figure, table and equation references identify their intended targets.
- Placeholders, questions and intended experiments are not presented as achieved facts.

## 5. Explain actionable findings

Identify the exact Markdown passage, issue type, effect and useful next action.
Distinguish evidence, logic, method, citation, requirement and presentation
issues. Prioritize consequential problems and preserve uncertainty. Scientific
and editorial judgments remain author guidance, not backend publication gates.

Save useful drafts with unresolved findings through the ordinary authoring
contract before preparing the final build. Neither tool success nor
`draft_done` is finalization. Never describe a pending revision candidate as
applied or an unsuccessful render as available.

## 6. Finalize in the existing Claude conversation

The same left conversation handles the requested final review, questions,
template adaptation and compile tools. Reuse its native context, verified
model/profile and conversation language. Keep the proposal's requested writing
language separately. Do not launch an isolated layout-model job, side
conversation or another model selector. Optional research helpers remain
read-only; the main assistant owns this finalization sequence.

The right panel presents **章审阅 → 模板 → 排版确认**. These final-stage steps
do not replace the normal Phase 0–5 authoring flow.

### Tool names and contracts

Use these exact MCP tool names, qualified with `mcp__llm4ad_stage__` in a native
tool list. Read the live tool schema instead of inventing extra fields.

| Tool name | Inputs and effect |
| --- | --- |
| `get_proposal_finalization` | Read fresh owned context: current source identity/hash, ordered chapters, content-hash review acknowledgements, selected actual template/resources, candidate build and confirmation state. This read neither approves chapters nor starts rendering. |
| `render_final_document` | Supply `source_version_id`, `expected_source_hash`, `adapter_path`, and optional `layout_plan` only when used. Reuse the platform compiler and all-page checks for the saved source; return the real artifact identity, diagnostics and findings. |
| `confirm_final_document` | Supply the exact checked source/build fields required by its current schema. Always present the native user permission card. Only approval may record server-side finalization; the assistant cannot grant it. |

### Chapter review and concrete material questions

1. Obtain fresh `get_proposal_finalization` context and read the actual complete
   S1–S9 chapters at its canonical paths, not only headings, a sample or a cached
   summary. Read state/log and prior author decisions for recovery. Preserve a
   legacy project's actual files and entry order.
2. Identify consequential unresolved material by exact chapter/passage. Ask a
   concrete native `AskUserQuestion` in the current conversation language, with
   actual options and the effect of leaving it unresolved. Do not keep a generic
   “需要决定” placeholder or treat silence as approval. Reuse already supplied
   facts. Missing CV, publications, resources, datasets and experiments remain
   unknown until supported; never fabricate them to make the document look done.
3. The author reviews each chapter in the UI. Its acknowledgement binds that
   chapter's current content hash; reading the chapter or answering a question
   is not an acknowledgement. Refresh context to check the real recorded marks.
   Do not mark them approved yourself or manufacture an approval in state/log.
4. Make scientific changes only in response to the author's remarks or approved
   corrections. Use the ordinary guarded stage publication before final render,
   resolve pending candidates normally, then refresh context. Changed chapter
   bytes reset their review marks. Template-only source changes retain review
   acknowledgements for unchanged chapter bytes, while the current source ID/hash
   still must be refreshed for rendering.

Working notes in S4 or any other chapter are source content. Keep them intact.
The renderer can distinguish a formal list inside a literature worksheet
and show just the references in the proof. Disclose this finding, show the
retained count and ask the author to verify the scope before confirmation.
If the boundary is unclear, review the complete chapter with the author.
Handle requested manuscript changes separately from the layout turn.

### Actual template adaptation and measured repair

1. Have the author choose the actual template through the UI or native
   `AskUserQuestion`. Respect an explicit existing choice and customization;
   never infer an institutional program or outline from a generic project.
   Inspect the saved configuration, template code/API and the current catalog
   context. A changed selection must become an ordinary source-guarded template
   revision before rendering; verify it in fresh context. An `AskUserQuestion`
   answer alone is not a saved template selection. A bundled sample is not the
   author's PDF.
2. Write a real derived `.typ` adapter at
   `/workspace/.research/drafts/typesetting/<source-id>/layout.typ`, replacing
   `<source-id>` with the current saved source identity. The renderer invokes
   the template and creates the title. Write only local style adjustments,
   such as `#set par(justify: true)`. Never add a second document wrapper,
   title or bibliography. Keep canonical Markdown,
   chapter order, formulas, citations, references and scientific wording intact.
   Do not embed a rephrased copy of the manuscript in the adapter or create a
   second canonical document. Use the saved template’s font sizes and spacing
   unless the author asks for an adjustment. In the Chinese research-document
   v2 design, the default baseline spacing is about 20 pt at 12 pt body size.
   For a 22 pt baseline at that size, set `#set par(leading: 13.25pt,
   spacing: 16.5pt)`. Keep other designs independent. After an adjustment,
   show the new proof for fresh approval and retain previous approved files.
   Canonical sources, including state/log, remain
   read-only throughout layout and confirmation.
3. Call `render_final_document(source_version_id, expected_source_hash,
   adapter_path, layout_plan=...)`, omitting `layout_plan` when unused. The scratch
   adapter is a required real file; an optional plan does not replace it. Use the
   existing compiler and returned source/build identity, never a local ad hoc
   compiler or a fabricated successful tool report.
4. Show the actual PDF and findings with page/bbox/source locators. Check the
   complete page count, retained chapters, authored numbering, tables, long
   identifiers, formulas, clipping and collisions. Compile success alone does
   not prove those checks ran. Preserve the prior successful PDF when a build
   fails. Make at most two targeted adapter repairs after the initial render
   for this requested source/build; then present remaining findings and ask for
   direction. Do not rephrase the manuscript or suppress findings to pass.
5. On a source conflict, refresh finalization context and retain the author's
   changes. Reconcile scientific changes through publication/review first; a
   template-only change keeps unchanged chapter review marks. Regenerate the
   adapter for the new exact source before rendering again. A late or old PDF
   can be shown for comparison but cannot approve the new source.

### Explicit confirmation and server-owned completion

Present the exact eligible checked PDF/build and remaining findings before
calling `confirm_final_document`. The call ALWAYS requires the native user
permission card; a phase choice, chapter checkbox, `AskUserQuestion` answer,
successful render or an earlier approval is not permission for this confirmation.
Never self-approve, answer the card for the author or use another publication
tool to bypass rejection. If approval is declined or context changes, retain
the artifact and ask for the next action without claiming completion.

After approval, the server records finalization status separately from source
files. Report only that returned state. Do not rewrite `proposal-state.json`
or `proposal-log.json`, mark sections complete in source, or call
`publish_research_revision` for post-confirmation bookkeeping: a new source
revision would invalidate the checked PDF. Later scientific remarks start a
normal reviewed edit/publication followed by a fresh render and confirmation.
