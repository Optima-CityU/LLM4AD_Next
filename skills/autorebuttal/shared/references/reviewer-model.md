# Reviewer model

Adapted from AutoRebuttal's reviewer-card model. See
[the adaptation attribution](../../ATTRIBUTION.md).

When reviewer-level analysis is useful, retain the stable reviewer identity.
Useful descriptors include the following, using only fields supported by the
current output schema when publishing:

- `reviewer_id`
- `sentiment`: positive / mixed / negative
- `movability`: supportive / swing / fixed
- `primary_concerns`
- `attitude`

Use these fields to prioritize central questions and decide which details
need explanation. The evidence determines the scope of each claim. Respect
the author's chosen stance regardless of sentiment or perceived movability.

Persona and movability are internal hypotheses, not facts to mention in the
response. The user's display label is presentation metadata and must never be
used as the stable reviewer identity.
