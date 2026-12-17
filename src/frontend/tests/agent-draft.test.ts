import { afterEach, expect, test, vi } from "vitest"
import * as drafts from "../src/components/AgentBridge/agentDraft"
import {
  agentDraftStorageKey,
  canRestoreAgentDraft,
  type OwnedAgentTurn,
  readAgentDraft,
  readOwnedAgentTurns,
  writeAgentDraft,
  writeOwnedAgentTurns,
} from "../src/components/AgentBridge/agentDraft"
import {
  projectPendingAgentMessages,
  recoverPendingAgentSend,
} from "../src/components/AgentBridge/agentSendFeedback"
import type { AgentMessage } from "../src/lib/agentBridge"

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

test("local delivery feedback never becomes evidence in the bridge journal", () => {
  const messages: AgentMessage[] = [
    { id: "old", role: "assistant", content: "Earlier answer", ordinal: 800 },
  ]
  const pending = {
    turnId: "pending-turn",
    text: "The original question",
    createdAt: "2026-12-10T04:00:00Z",
    phase: "sending" as const,
  }
  const projected = projectPendingAgentMessages(messages, pending)
  expect(messages).toHaveLength(1)
  expect(projected).toHaveLength(2)
  expect(projected[1]).toMatchObject({
    id: pending.turnId,
    turn_id: pending.turnId,
    ordinal: 801,
    pending_send_state: "sending",
  })
  const canonical: AgentMessage[] = [
    ...messages,
    {
      id: pending.turnId,
      turn_id: pending.turnId,
      role: "user",
      content: pending.text,
    },
  ]
  expect(projectPendingAgentMessages(canonical, pending)).toBe(canonical)
  expect(projectPendingAgentMessages(messages, null)).toBe(messages)
})

test("an unrelated assistant row cannot acknowledge a pending user message", () => {
  const pending = {
    turnId: "pending-turn",
    text: "Question",
    createdAt: "2026-12-10T04:00:00Z",
    phase: "unconfirmed" as const,
  }
  const messages: AgentMessage[] = [
    {
      id: "other",
      turn_id: pending.turnId,
      role: "assistant",
      content: "A fragment",
    },
  ]
  expect(projectPendingAgentMessages(messages, pending)).toHaveLength(2)
})

test("unfinished delivery ownership survives reload without recovering edits or accepted turns", () => {
  const key = "owned-delivery"
  const pendingId = "11111111-2222-4333-8444-555555555555"
  const acceptedId = "66666666-7777-4888-8999-aaaaaaaaaaaa"
  const editId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
  const owned: OwnedAgentTurn = {
    text: "Original pending text",
    draftStamp: "before-send",
    clearedStamp: "cleared-after-send",
    withdrawn: false,
    restored: false,
    fromComposer: true,
    origin: "composer",
    delivery: "sending",
    createdAt: "2026-12-10T04:00:00Z",
  }
  writeOwnedAgentTurns(
    key,
    new Map([
      [pendingId, owned],
      [acceptedId, { ...owned, delivery: "accepted" }],
      [
        editId,
        {
          ...owned,
          origin: "edit",
          replaceMessageId: "old-user",
          expectedHistoryRevision: 3,
        },
      ],
    ]),
  )
  const recovered = readOwnedAgentTurns(key)
  expect(recovered.get(pendingId)).toEqual(owned)
  expect(recoverPendingAgentSend(recovered)).toEqual({
    turnId: pendingId,
    text: owned.text,
    createdAt: owned.createdAt,
    phase: "unconfirmed",
  })
  recovered.delete(pendingId)
  expect(recoverPendingAgentSend(recovered)).toBeNull()
})

test("a session draft survives unavailable persistent storage", () => {
  const key = "draft:workspace:session"
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError")
  })
  writeAgentDraft(key, { text: "Session only", stamp: "ours" })
  expect(readAgentDraft(key)).toEqual({ text: "Session only", stamp: "ours" })
})

test("a legacy draft migrates once without losing its captured edit revision", () => {
  const key = "draft:workspace:session"
  const draft = {
    text: "Saved edit",
    stamp: "old",
    replaceMessageId: "message",
    expectedHistoryRevision: 4,
  }
  localStorage.setItem(key, JSON.stringify(draft))
  expect(readAgentDraft(key)).toEqual(draft)
  expect(localStorage.getItem(key)).toBeNull()
  expect(JSON.parse(localStorage.getItem(agentDraftStorageKey(key))!)).toEqual(
    draft,
  )
  expect(readAgentDraft(key)).toEqual(draft)
})

test("different tab sessions retain independent drafts in one shared local store", () => {
  const key = "draft:workspace:session"
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-a")
  writeAgentDraft(key, { text: "Tab A", stamp: "a" })
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-b")
  expect(readAgentDraft(key).text).toBe("")
  writeAgentDraft(key, { text: "Tab B", stamp: "b" })
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-a")
  expect(readAgentDraft(key).text).toBe("Tab A")
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-b")
  expect(readAgentDraft(key).text).toBe("Tab B")
})

test("a duplicated tab's session draft takes priority over another tab's persistent backup", () => {
  const key = "draft:workspace:session"
  sessionStorage.setItem("llm4ad:agent-draft-tab", "copied-owner")
  writeAgentDraft(key, { text: "This tab", stamp: "ours" })
  localStorage.setItem(
    agentDraftStorageKey(key),
    JSON.stringify({ text: "Other tab", stamp: "theirs" }),
  )
  expect(readAgentDraft(key).text).toBe("This tab")
})

const key = "draft:workspace:session"
const edit = {
  text: "Revise the earlier question",
  stamp: "captured-edit",
  replaceMessageId: "original-message",
  expectedHistoryRevision: 0,
}

test("starting, clearing and reloading an edit never replaces the ordinary draft", () => {
  const composer = { text: "Unsent ordinary question", stamp: "ordinary" }
  writeAgentDraft(key, composer)
  drafts.writeAgentEditDraft(key, edit)
  expect(drafts.readAgentDrafts(key)).toEqual({ composer, edit })
  expect(drafts.readAgentEditDraft(key)).toEqual(edit)

  const cleared = { text: "", stamp: "edit-saved-or-cancelled" }
  drafts.writeAgentEditDraft(key, cleared)
  expect(drafts.readAgentDrafts(key)).toEqual({ composer, edit: cleared })
  expect(readAgentDraft(key)).toEqual(composer)
})

test("legacy edit migration preserves the target and captured revision without filling the composer", () => {
  writeAgentDraft(key, edit)
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(edit)
  expect(recovered.composer).toEqual({ text: "", stamp: expect.any(String) })
  expect(recovered.composer.stamp).not.toBe(edit.stamp)
  expect(recovered.composer.stamp).not.toBe("initial")
  expect(readAgentDraft(key)).toEqual(recovered.composer)
  expect(drafts.readAgentEditDraft(key)).toEqual(edit)
  expect(drafts.readAgentDrafts(key)).toEqual(recovered)
})

test.each([
  { text: "Newer edit", stamp: "newer", replaceMessageId: "other-message" },
  { text: "", stamp: "intentionally-cleared" },
])("an existing edit lane wins over an obsolete legacy edit: $stamp", (newer) => {
  writeAgentDraft(key, edit)
  writeAgentDraft(`${key}:edit`, newer)
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(newer)
  expect(recovered.composer.text).toBe("")
  expect(readAgentDraft(key)).toEqual(recovered.composer)
  expect(drafts.readAgentDrafts(key)).toEqual(recovered)
})

test("a persisted empty edit with the initial stamp still prevents legacy resurrection", () => {
  writeAgentDraft(key, edit)
  const cleared = { text: "", stamp: "initial" }
  writeAgentDraft(`${key}:edit`, cleared)
  expect(drafts.readAgentDrafts(key).edit).toEqual(cleared)
  expect(readAgentDraft(key).text).toBe("")
})

test("separate tab backups retain both lanes and migrate only the owning tab's legacy edit", () => {
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-a")
  writeAgentDraft(key, edit)
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-b")
  const composerB = { text: "Tab B ordinary", stamp: "b-composer" }
  const editB = { ...edit, text: "Tab B edit", stamp: "b-edit" }
  writeAgentDraft(key, composerB)
  drafts.writeAgentEditDraft(key, editB)

  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-a")
  const recoveredA = drafts.readAgentDrafts(key)
  expect(recoveredA.edit).toEqual(edit)
  expect(recoveredA.composer.text).toBe("")
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-b")
  expect(drafts.readAgentDrafts(key)).toEqual({
    composer: composerB,
    edit: editB,
  })
  sessionStorage.clear()
  sessionStorage.setItem("llm4ad:agent-draft-tab", "tab-a")
  expect(drafts.readAgentDrafts(key)).toEqual(recoveredA)
})

test("session-only edit migration keeps a readable copy before clearing the legacy composer", () => {
  sessionStorage.setItem(key, JSON.stringify(edit))
  vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError")
  })
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(edit)
  expect(JSON.parse(sessionStorage.getItem(`${key}:edit`)!)).toEqual(edit)
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(recovered.composer)
  expect(drafts.readAgentDrafts(key)).toEqual(recovered)
})

test("persistent-only edit migration works when session storage is unavailable", () => {
  localStorage.setItem(key, JSON.stringify(edit))
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError")
  })
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(edit)
  expect(JSON.parse(localStorage.getItem(`${key}:edit`)!)).toEqual(edit)
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(recovered.composer)
  expect(drafts.readAgentDrafts(key)).toEqual(recovered)
})

test("failed destination writes preserve the only legacy copy and allow a later migration", () => {
  localStorage.setItem(key, JSON.stringify(edit))
  const setItem = Storage.prototype.setItem
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    storageKey: string,
    value: string,
  ) {
    if (storageKey.startsWith(`${key}:edit`))
      throw new DOMException("Full", "QuotaExceededError")
    return setItem.call(this, storageKey, value)
  })

  const inMemory = drafts.readAgentDrafts(key)
  expect(inMemory.edit).toEqual(edit)
  expect(inMemory.composer.text).toBe("")
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(edit)
  expect(sessionStorage.getItem(`${key}:edit`)).toBeNull()
  vi.restoreAllMocks()
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(edit)
  expect(recovered.composer.text).toBe("")
  expect(readAgentDraft(key)).toEqual(recovered.composer)
  expect(drafts.readAgentEditDraft(key)).toEqual(edit)
})

test("an unreadable destination cannot authorize clearing the only readable legacy copy", () => {
  localStorage.setItem(key, JSON.stringify(edit))
  const getItem = Storage.prototype.getItem
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
    this: Storage,
    storageKey: string,
  ) {
    if (storageKey.startsWith(`${key}:edit`))
      throw new DOMException("Blocked", "SecurityError")
    return getItem.call(this, storageKey)
  })
  const recovered = drafts.readAgentDrafts(key)
  expect(recovered.edit).toEqual(edit)
  expect(recovered.composer.text).toBe("")
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(edit)
})

test("editor restoration uses its own empty stamp and leaves the ordinary draft alone", () => {
  const composer = { text: "Ordinary remains", stamp: "ordinary" }
  const cleared = { text: "", stamp: "edit-cleared" }
  writeAgentDraft(key, composer)
  drafts.writeAgentEditDraft(key, cleared)
  expect(
    canRestoreAgentDraft(
      cleared.stamp,
      cleared,
      drafts.readAgentEditDraft(key),
    ),
  ).toBe(true)
  drafts.writeAgentEditDraft(key, { text: "", stamp: "newer-edit-cleared" })
  expect(
    canRestoreAgentDraft(
      cleared.stamp,
      cleared,
      drafts.readAgentEditDraft(key),
    ),
  ).toBe(false)
  expect(readAgentDraft(key)).toEqual(composer)
})

const turnId = "11111111-1111-4111-8111-111111111111"
const owned: OwnedAgentTurn = {
  text: "Pending send",
  draftStamp: "submitted",
  clearedStamp: "cleared",
  withdrawn: false,
  restored: false,
  fromComposer: true,
}

test.each([
  "composer",
  "edit",
] as const)("owned %s turns retain origin, edit target and zero revision across reload", (origin) => {
  const value = {
    ...owned,
    origin,
    replaceMessageId: edit.replaceMessageId,
    expectedHistoryRevision: 0,
  }
  writeOwnedAgentTurns(key, new Map([[turnId, value]]))
  expect(readOwnedAgentTurns(key).get(turnId)).toEqual(value)
})

test("legacy owned turns retain their existing shape without invented origin or revision", () => {
  writeOwnedAgentTurns(key, new Map([[turnId, owned]]))
  expect(readOwnedAgentTurns(key).get(turnId)).toEqual(owned)
})

test("layout protection round-trips through ownership and the tab's draft backup independently of edits", () => {
  const layoutSourceVersionId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
  const scoped = { ...owned, layoutSourceVersionId }
  writeOwnedAgentTurns(key, new Map([[turnId, scoped]]))
  expect(readOwnedAgentTurns(key).get(turnId)).toEqual(scoped)

  const composer = {
    text: scoped.text,
    stamp: "restored",
    layoutSourceVersionId,
  }
  writeAgentDraft(key, composer)
  drafts.writeAgentEditDraft(key, edit)
  sessionStorage.removeItem(key)
  expect(drafts.readAgentDrafts(key)).toEqual({ composer, edit })
})

test("layout protection cannot silently degrade to an ordinary retry on malformed storage", () => {
  const invalid = { ...owned, layoutSourceVersionId: "invalid" }
  sessionStorage.setItem(key, JSON.stringify([[turnId, invalid]]))
  expect(readOwnedAgentTurns(key).size).toBe(0)
  sessionStorage.setItem(key, JSON.stringify({ ...invalid, stamp: "restored" }))
  expect(readAgentDraft(key)).toEqual({ text: "", stamp: "initial" })
})

test.each([
  { origin: "footer" },
  { origin: null },
  { replaceMessageId: 42 },
  { expectedHistoryRevision: -1 },
  { expectedHistoryRevision: 1.5 },
  { expectedHistoryRevision: "4" },
  { expectedHistoryRevision: Number.MAX_SAFE_INTEGER + 1 },
])("invalid owned edit metadata is not restored: %j", (invalid) => {
  const otherId = "22222222-2222-4222-8222-222222222222"
  sessionStorage.setItem(
    key,
    JSON.stringify([
      [turnId, { ...owned, ...invalid }],
      [otherId, owned],
    ]),
  )
  expect([...readOwnedAgentTurns(key)]).toEqual([[otherId, owned]])
})
