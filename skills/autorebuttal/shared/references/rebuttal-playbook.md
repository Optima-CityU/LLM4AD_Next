# Rebuttal Playbook

Adapted without workflow compression from AutoRebuttal's rebuttal playbook.
See [the adaptation attribution](../../ATTRIBUTION.md).

## Concern Extraction

Convert each review into atomic concerns with this schema:

- reviewer
- concern
- concern type
- severity
- answer source
- draft move

Recommended concern types:

- novelty
- technical correctness
- missing baseline
- missing ablation
- unclear writing
- scope mismatch
- limitation / threat to validity
- reproducibility
- citation / positioning

## Reviewer Persona Layer

Use persona labels only as internal reasoning tools.

| Persona | Typical signal | Response emphasis |
| --- | --- | --- |
| Empirical skeptic | asks for more experiments, ablations, baselines | clarify existing evidence, bound promises, use placeholders instead of invented numbers |
| Theory skeptic | questions proof, assumptions, guarantees | restate assumptions, point to derivation, acknowledge limits explicitly |
| Clarity reviewer | says writing is unclear or hard to follow | simplify, point to passages, propose a specific clarification |
| Novelty skeptic | says difference from prior work is unclear | sharpen distinction, contrast with nearest baselines, cite existing text or planned wording edits |
| Reproducibility reviewer | asks for implementation detail or setup | point to settings, release plans, appendix detail, and what will be clarified |
| Scope reviewer | asks for work beyond rebuttal scope | explain the scope boundary and discuss only author-approved plans |

## Shared-Issue Strategy

When multiple reviewers raise the same issue:

1. Write one shared internal answer.
2. Reuse its logic consistently across reviewers.
3. Keep reviewer-specific wording light.

This avoids contradiction and unnecessary repetition.

## Draft Moves

Use one primary move per concern:

| Concern type | Primary move | Backup move |
| --- | --- | --- |
| Existing misunderstanding | clarify with a line / table / section reference | suggest a wording revision |
| Genuine missing evidence | acknowledge gap and add placeholder | request specific author verification |
| Excessive or out-of-scope demand | respectfully bound the scope | frame as future work |
| Weak positioning | sharpen contrast to prior work | propose clearer framing |
| Writing complaint | simplify wording and structure | suggest a clearer roadmap paragraph |

## Tone Rules

- Follow the author's evidence-led stance. Keep any thanks specific and optional.
- Check the strongest contrary evidence before agreeing or disagreeing.
- Answer the concern directly.
- Avoid emotional language.
- Avoid "obviously", "clearly", and similar dismissive words.
- Prefer short paragraphs over long rhetorical blocks.

## Placeholder Policy

Use placeholders only for missing evidence, never for ideas the authors do not
actually intend to provide.

Allowed examples:

- `XX`
- `[RESULT-TO-FILL]`
- `[TABLE-PLACEHOLDER]`
- `[IF-RUN-LATER]`

Do not surround placeholders with fake certainty.

Good:

- "If the run is completed before camera-ready, we will report the value as `XX`."

Bad:

- "The final result will likely improve by `XX`."

## Final Internal Checklist

- Did we answer every substantive concern exactly once?
- Are shared issues consistent across reviewers?
- Did we avoid inventing evidence?
- Has the author authorized each commitment, and is the timeline realistic?
- Does the tone stay polite and concrete?
