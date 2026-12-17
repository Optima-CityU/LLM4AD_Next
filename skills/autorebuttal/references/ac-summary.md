<!-- LLM4AD extension of the YoujunZhao/AutoRebuttal adaptation; see ../ATTRIBUTION.md. -->

# Author-to-AC/chair message

Generate a letter only on the author's explicit request. Discussion, drafting
answers and finishing a reviewer response never trigger one automatically.
Refresh workflow and region context. For every active report UUID require
an entry with `current: true` in `reviewer_responses`. Use the assembled
texts together with their current revisions. If a report is missing or
stale, identify the gap and preserve any prior letter. Continue discussion.
Original reports and paper passages are read-only evidence.

Use the [evidence-led stance](evidence-led-stance.md) for this request.
For each disputed point, check the strongest contrary passage and carry
forward the limitations of the confirmed answers. Follow the
[evidence policy](../shared/references/evidence-policy.md) for source links.

Write from the author to the AC/chair, not in the chair's voice. Synthesize
cross-reviewer concerns, concrete answers already supplied and material
limitations. Do not copy the whole reviewer-by-reviewer response or invent
experiments, evidence, score predictions, manuscript changes or commitments.
Unresolved placeholders remain unresolved and must not become completed claims.

Follow an actual author-supplied submission language or venue format. Do not
require missing venue metadata merely to write a useful message. Conversation
presentation preferences are separate from the requested submission language.

Use `publish_research_revision` with the captured base and a fresh key.
Send `type="ac_summary"`, the authors' `message` and optional `citations`.
Copy each `claim` from this letter. Recheck the original `quote` and include
the report UUID for a review or the relative manifest path for a paper or
supplement. Keep controls and navigation markers out of the message.
The server records the source revisions. The letter stays separate from each
reviewer's answer. Never confirm, approve or submit on the author's behalf.
