# AutoRebuttal adaptation attribution

The methods in this directory are an architectural adaptation of
[YoujunZhao/AutoRebuttal](https://github.com/YoujunZhao/AutoRebuttal), pinned
for this adaptation at commit `39a62b82e73eec79050b00133b33acefd4fcd749`.

Upstream provides one end-to-end Markdown skill and deterministic helper
scripts. LLM4AD preserves its reviewer-model, evidence-first, response
strategy, drafting, and compliance ideas. The unified `autorebuttal-workflow` Skill selects relevant internal methods in
one coordinator conversation. Original methods remain under `references/` and
shared guidance remains under `shared/`. Optional read-only workers return text
diffs and evidence, without scratch files, Write/Edit or publication permissions.
LLM4AD adds an optional AC/Chair message artifact that synthesizes the
current author response; this independent output is a local extension, not an
upstream feature.
Historical public adapter keys remain compatible with persisted work; they do
not define normal publication instructions, fixed phases or stage locks. The
pinned revision records provenance, not verification of the latest upstream or
current venue requirements.

The LLM4AD adaptation intentionally differs in these ways:

- The paper source is a read-only Markdown or LaTeX project supplied by the author.
- Authors save and correct original reports through the review panel. All
  agents have read-only access. New reports pasted in chat require the
  author's manual confirmation through Add Review. Analysis uses the saved
  report UUIDs and retains prior versions.
- The OpenReview browser importer was removed. The author supplies review text
  directly rather than asking the agent to retrieve or verify a forum page.
- The main agent saves `review_analysis` and `rebuttal_entry` incrementally.
  A requested `reviewer_response` combines a brief opening with the author's
  confirmed answers. A separate `ac_summary` requires an explicit request
  and current responses to all reviews.
- Backend checks cover wire contracts, ownership and source/version integrity,
  not scientific adequacy or completion of a prescribed research method.
- The coordinator reports started logical research work, goals, approaches and
  outcomes; child-tool activity is not a separate right-panel step.
- The upstream experiment ledger and experiment runner are not enabled in the
  read-only rebuttal runtime. Missing measurements remain explicit author
  placeholders governed by the evidence-first policy.
- The workspace retains individual replies and reviewer-specific drafts.
  A combined Markdown or plain-text `rebuttal` remains available on request.
- Numeric response-budget allocation and enforcement are intentionally omitted
  from this integration.
- Revision of the response is supported while the submitted paper remains
  read-only; the upstream paper-rewrite mode is not part of this adaptation.
- Reviewer feedback accepts manually entered Markdown or plain text, not the
  upstream PDF/OCR review-ingestion path.
- The adaptation does not emit upstream's dual Markdown and LaTeX response
  outputs; it emits one canonical Markdown or plain-text submission artifact.

Current author text and scoped request approvals are protected by captured
revision checks; a candidate is not described as applied. Original reviews stay
inspectable with stable identities and versioned evidence. Earlier response
artifacts, source revisions and output history remain accessible.
Publisher protection is based on actual manual author edits since the last
agent publication, rather than approval of every automatic draft. Explicit
scoped response requests keep their independent author-acceptance flow.

The upstream MIT license is preserved unchanged in `LICENSE.AutoRebuttal`.

## Critical review and evidence checks

The [review method](references/evidence-led-stance.md) in this workflow adapts
the following MIT-licensed skills. The links and hashes identify the original
SKILL.md files before adaptation.

- [obra/superpowers, receiving-code-review](https://github.com/obra/superpowers/blob/522986dabe61efd8bee711a6ffe30df679cf6195/skills/receiving-code-review/SKILL.md)
  supplies the six-step feedback process, review of conflicting requests,
  order of work, and correction after an unsuccessful objection.
  [License](shared/licenses/superpowers.md).
  SHA-256 `091df1629510af1b92fc4abd6f96732ebedb4cb2c0f3457e8f2740b0504a2438`.
- [K-Dense-AI/science-superpowers, receiving-critical-review](https://github.com/K-Dense-AI/science-superpowers/blob/0374bdf82c2372bdf1667e3c762146c3a29215f5/skills/receiving-critical-review/SKILL.md)
  supplies the study-design checks, bias and pre-registration safeguards,
  and handling of unverifiable methodological requests.
  [License](shared/licenses/science-superpowers.md).
  SHA-256 `48af2ab8bb593c000af2c3ba22af254f86ea241c04e33fb908886a305977917f`.
- [Telos-evals/anti-sycophancy](https://github.com/Telos-evals/anti-sycophancy/blob/7f2a047a098f94ea0ab0049922f0c810f7ea451f/SKILL.md)
  supplies the four pre-publication checks and the reverse check for
  unnecessary opposition. [License](shared/licenses/anti-sycophancy.md).
  SHA-256 `ecd8edae2d703b9ad7f5ee9ba85d143e18152068405e9617cb94bc58c55f904f`.

The adaptation uses saved manuscripts, author evidence and original reports.
It scopes unresolved questions to affected points, leaves experiments and
submission under author control, and varies the emphasis of supported
disagreement. It installs no global hooks, commands or external tools.
