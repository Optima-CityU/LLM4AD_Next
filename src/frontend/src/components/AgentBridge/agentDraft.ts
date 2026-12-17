import { isUuid } from "./agentPresentation"

export type AgentDraft = {
  text: string
  stamp: string
  replaceMessageId?: string
  expectedHistoryRevision?: number
  readonly layoutSourceVersionId?: string
}

/** Keep durable draft storage private to this tab's browser session. */
export function agentDraftStorageKey(key: string): string {
  try {
    const ownerKey = "llm4ad:agent-draft-tab"
    let owner = sessionStorage.getItem(ownerKey)
    if (!owner) {
      owner = crypto.randomUUID()
      sessionStorage.setItem(ownerKey, owner)
    }
    return `${key}:tab:${owner}`
  } catch {
    return key
  }
}

export type OwnedAgentTurn = {
  text: string
  composerText?: string
  discussionToken?: string
  draftStamp: string
  clearedStamp?: string
  withdrawn: boolean
  restored: boolean
  fromComposer: boolean
  origin?: "composer" | "edit"
  replaceMessageId?: string
  expectedHistoryRevision?: number
  readonly layoutSourceVersionId?: string
  delivery?: "preparing" | "sending" | "unconfirmed" | "accepted"
  createdAt?: string
}

/** Never recover a malformed protected request as an unrestricted message. */
function validLayoutScope(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && isUuid(value))
}

/** Recover this tab's pending send ownership without creating a submission queue. */
export function readOwnedAgentTurns(key: string): Map<string, OwnedAgentTurn> {
  const turns = new Map<string, OwnedAgentTurn>()
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return turns
    const entries: unknown = JSON.parse(raw)
    if (!Array.isArray(entries)) return turns
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const [id, value] = entry
      if (
        typeof id !== "string" ||
        !isUuid(id) ||
        !value ||
        typeof value !== "object" ||
        typeof value.text !== "string" ||
        typeof value.draftStamp !== "string" ||
        typeof value.withdrawn !== "boolean" ||
        typeof value.restored !== "boolean" ||
        typeof value.fromComposer !== "boolean" ||
        (value.clearedStamp !== undefined &&
          typeof value.clearedStamp !== "string") ||
        (value.origin !== undefined &&
          value.origin !== "composer" &&
          value.origin !== "edit") ||
        (value.delivery !== undefined &&
          !["preparing", "sending", "unconfirmed", "accepted"].includes(
            value.delivery,
          )) ||
        (value.createdAt !== undefined &&
          typeof value.createdAt !== "string") ||
        (value.replaceMessageId !== undefined &&
          typeof value.replaceMessageId !== "string") ||
        !validLayoutScope(value.layoutSourceVersionId) ||
        (value.expectedHistoryRevision !== undefined &&
          (!Number.isSafeInteger(value.expectedHistoryRevision) ||
            value.expectedHistoryRevision < 0))
      )
        continue
      turns.set(id, {
        text: value.text,
        ...(typeof value.composerText === "string"
          ? { composerText: value.composerText }
          : {}),
        ...(typeof value.discussionToken === "string"
          ? { discussionToken: value.discussionToken }
          : {}),
        draftStamp: value.draftStamp,
        ...(typeof value.clearedStamp === "string"
          ? { clearedStamp: value.clearedStamp }
          : {}),
        withdrawn: value.withdrawn,
        restored: value.restored,
        fromComposer: value.fromComposer,
        ...(value.origin !== undefined ? { origin: value.origin } : {}),
        ...(value.delivery !== undefined ? { delivery: value.delivery } : {}),
        ...(value.createdAt !== undefined
          ? { createdAt: value.createdAt }
          : {}),
        ...(value.replaceMessageId !== undefined
          ? { replaceMessageId: value.replaceMessageId }
          : {}),
        ...(value.layoutSourceVersionId !== undefined
          ? { layoutSourceVersionId: value.layoutSourceVersionId }
          : {}),
        ...(value.expectedHistoryRevision !== undefined
          ? { expectedHistoryRevision: value.expectedHistoryRevision }
          : {}),
      })
    }
  } catch {
    // Session storage can be blocked or contain an incomplete previous write.
  }
  return turns
}

export function writeOwnedAgentTurns(
  key: string,
  turns: Map<string, OwnedAgentTurn>,
): void {
  try {
    if (turns.size) sessionStorage.setItem(key, JSON.stringify([...turns]))
    else sessionStorage.removeItem(key)
  } catch {
    // In-memory ownership still protects newer drafts when storage is unavailable.
  }
}

export function readAgentDraft(key: string): AgentDraft {
  const draft = storedAgentDraft(key)
  if (!draft) return { text: "", stamp: "initial" }
  writeAgentDraft(key, draft)
  if (agentDraftStorageKey(key) !== key)
    try {
      localStorage.removeItem(key)
    } catch {
      // Migration cleanup cannot invalidate a successfully read draft.
    }
  return draft
}

export function writeAgentDraft(key: string, draft: AgentDraft): void {
  const raw = JSON.stringify(draft)
  try {
    sessionStorage.setItem(key, raw)
  } catch {
    // A persistent backup can remain available when session storage is blocked.
  }
  try {
    localStorage.setItem(agentDraftStorageKey(key), raw)
  } catch {
    // The in-memory draft remains usable when persistent storage is unavailable.
  }
}

/** Read a draft without rewriting or deleting its only stored copy. */
function storedAgentDraft(key: string): AgentDraft | undefined {
  let raw: string | null = null
  try {
    raw = sessionStorage.getItem(key)
  } catch {
    // The persistent backup may still be readable.
  }
  if (raw === null)
    try {
      raw =
        localStorage.getItem(agentDraftStorageKey(key)) ??
        localStorage.getItem(key)
    } catch {
      // A failed read cannot confirm a durable migration destination.
    }
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw)
    if (
      typeof value?.text !== "string" ||
      typeof value?.stamp !== "string" ||
      !validLayoutScope(value.layoutSourceVersionId)
    )
      return undefined
    return {
      text: value.text,
      stamp: value.stamp,
      ...(value.layoutSourceVersionId !== undefined
        ? { layoutSourceVersionId: value.layoutSourceVersionId }
        : {}),
      ...(typeof value.replaceMessageId === "string"
        ? { replaceMessageId: value.replaceMessageId }
        : {}),
      ...(Number.isSafeInteger(value.expectedHistoryRevision) &&
      value.expectedHistoryRevision >= 0
        ? { expectedHistoryRevision: value.expectedHistoryRevision }
        : {}),
    }
  } catch {
    return undefined
  }
}

function sameAgentDraft(
  stored: AgentDraft | undefined,
  draft: AgentDraft,
): boolean {
  return Boolean(
    stored &&
      stored.text === draft.text &&
      stored.stamp === draft.stamp &&
      stored.layoutSourceVersionId === draft.layoutSourceVersionId &&
      stored.replaceMessageId === draft.replaceMessageId &&
      stored.expectedHistoryRevision === draft.expectedHistoryRevision,
  )
}

export function readAgentEditDraft(baseKey: string): AgentDraft {
  return readAgentDraft(`${baseKey}:edit`)
}

export function writeAgentEditDraft(baseKey: string, draft: AgentDraft): void {
  writeAgentDraft(`${baseKey}:edit`, draft)
}

/** Recover independent composers and migrate an older shared history editor once. */
export function readAgentDrafts(baseKey: string): {
  composer: AgentDraft
  edit: AgentDraft
} {
  const legacy = storedAgentDraft(baseKey)
  if (!legacy?.replaceMessageId)
    return {
      composer: readAgentDraft(baseKey),
      edit: readAgentEditDraft(baseKey),
    }

  // Any stored editor, including a deliberately empty one, supersedes legacy text.
  const editKey = `${baseKey}:edit`
  const edit = storedAgentDraft(editKey) ?? legacy
  writeAgentEditDraft(baseKey, edit)
  const composer = { text: "", stamp: crypto.randomUUID() }
  if (sameAgentDraft(storedAgentDraft(editKey), edit)) {
    writeAgentDraft(baseKey, composer)
    if (sameAgentDraft(storedAgentDraft(baseKey), composer))
      try {
        if (agentDraftStorageKey(baseKey) !== baseKey)
          localStorage.removeItem(baseKey)
      } catch {
        // Cleanup is optional after a readable editor copy has been confirmed.
      }
  }
  return { composer, edit }
}

/** A newer edit, including typing followed by clearing, owns the empty composer. */
export function canRestoreAgentDraft(
  clearedStamp: string | undefined,
  current: AgentDraft,
  persisted: AgentDraft,
): boolean {
  return Boolean(
    clearedStamp &&
      !current.text &&
      !current.replaceMessageId &&
      current.stamp === clearedStamp &&
      (persisted.stamp === "initial" || persisted.stamp === clearedStamp),
  )
}
