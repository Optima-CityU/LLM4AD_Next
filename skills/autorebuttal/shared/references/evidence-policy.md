# Evidence policy

Adapted from AutoRebuttal's evidence ledger and measured-experiment guidance.
See [the adaptation attribution](../../ATTRIBUTION.md).

When the current output schema includes an evidence-status field, preserve
these distinctions. If the field is absent, keep the distinctions clear in the
response without inventing new wire metadata:

- `source_grounded`: directly supported by the submitted paper.
- `verified`: supported by explicit author-provided evidence outside the paper.
- `placeholder`: a concrete value or experiment is still required.
- `needs_author`: only the author can decide or attest to the claim.

Never turn a planned experiment into a completed result. Never fabricate
numbers, citations, reviewer intent, implementation details, or venue rules.
Use visible placeholders such as `[AUTHOR: insert measured result for ...]`.
Do not hide uncertainty with vague claims like “results will be provided.”

## Connect each point to its sources

Read the current `review_original` region and the actual source files before
quoting. The reviewer establishes what was asked. The paper, supplements and
verified author evidence establish what can be answered. For each disputed
fact, check the strongest contrary passage before deciding what to defend.

- Begin with `review_analysis.concerns[].citations`. For each concern capture
  the reviewer's exact words and any relevant paper or supplement passages
  already found. Keep the assistant's interpretation in `concern`.
- While drafting, recheck and extend those links in `rebuttal_entry.entry.citations`.
  Include the original question and the evidence for the answer. Link every
  material claim to the specific passage that supports or qualifies it.
  Refresh links when wording changes. In a requested full rebuttal use
  `entries[].citations` or `global_response.citations` for shared claims.
- Use a separate citation object per passage. Required fields are `source`
  (`review`, `paper` or `supplement`) and a nonempty verbatim `quote`. Copy a
  contiguous raw excerpt including original spelling, markup and punctuation.
  Omit line numbers added by the viewer. Never translate or splice quotes.
  Preserve useful legacy `source_refs` separately.
- For `review`, use the saved `review_id`. It can be omitted for that report's
  own concern or response. Specify the UUID for a shared answer or AC letter.
  For `paper` and `supplement`, use the exact relative manifest `path` of the
  file containing the passage, including subdirectories. Exclude workspace
  prefixes, absolute paths, URLs and storage keys.
- Include a verified `section` when useful to the reader. For repeated words,
  choose a distinctive excerpt or disambiguate it with a one-based PDF `page`
  or short verbatim adjacent `before` and `after` snippets. For image-only
  pages without readable text, flag the gap. Copy `claim` exactly from the
  `response` or AC `message`. Omit it on concerns. Optional strings default
  to empty. Omit unknown hints and never guess page numbers.
- The server computes locations, versions, match status, offsets and PDF
  rectangles. Never send these derived fields. A `located` match proves only
  that the excerpt occurs. Read the surrounding argument before relying on it.
  For `ambiguous`, `missing` or `stale` links, recheck current sources. Never
  pick an arbitrary occurrence or reuse outdated positions. Flag unresolved
  evidence, qualify the claim and continue drafting. If no passage can be
  verified, omit that citation. Keep author-only evidence explicit.
- Keep copied text clean. Never insert system tags, footnote markers or
  citation IDs for navigation. Preserve ordinary scholarly references and
  the author's wording. A scoped edit still needs an explicit author decision.

## Example of four publication artifacts

These fictional values illustrate the wire format. Replace them with actual
saved identities and excerpts. A single Analyze and draft request covers
the first two outputs. Here a reviewer questions test-set tuning and the
Methods section identifies the validation split.

```json
{
  "type": "review_analysis",
  "review_id": "2fbad463-3fdf-4891-bdaa-089abd5039be",
  "concerns": [{
    "id": "threshold", "reviewer_id": "2fbad463-3fdf-4891-bdaa-089abd5039be",
    "label": "Q", "concern": "Which split was used for threshold selection?",
    "citations": [
      {"source": "review", "quote": "Was the threshold tuned on the test set?"},
      {"source": "paper", "path": "paper.md", "section": "Methods", "quote": "We selected the threshold on the validation split."}
    ]
  }]
}
```

```json
{
  "type": "rebuttal_entry",
  "entry": {
    "id": "threshold-answer", "reviewer_id": "2fbad463-3fdf-4891-bdaa-089abd5039be",
    "label": "Q", "title": "Threshold selection", "concern_ids": ["threshold"],
    "response": "As described in Methods, we selected the threshold on the validation split.",
    "evidence_status": "source_grounded",
    "citations": [
      {"source": "review", "quote": "Was the threshold tuned on the test set?", "claim": "selected the threshold"},
      {"source": "paper", "path": "paper.md", "section": "Methods", "quote": "We selected the threshold on the validation split.", "claim": "we selected the threshold on the validation split"}
    ]
  }
}
```

Only when the author requests assembly and has confirmed the answers, supply
the opening alone with the report identity. The answers inherit their links.

```json
{"type": "reviewer_response", "review_id": "2fbad463-3fdf-4891-bdaa-089abd5039be", "opening": "We address the concern about test-set tuning below."}
```

Only when explicitly asked for a letter and all reports have current
responses, attach evidence to the wording actually used in the letter.

```json
{
  "type": "ac_summary",
  "message": "Dear Area Chair, we clarified that threshold selection used the validation split.",
  "citations": [
    {"source": "paper", "path": "paper.md", "quote": "We selected the threshold on the validation split.", "claim": "threshold selection used the validation split"}
  ]
}
```
