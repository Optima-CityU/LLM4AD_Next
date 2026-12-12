import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FileCheck2,
  Loader2,
  MessageSquareQuote,
  Search,
  Settings2,
  Upload,
  X,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import {
  type AgentTurnSnapshot,
  ApiError,
  Llm4AdAgentBridgeService,
  type PaperConversationPreferences,
  type PaperRegion,
  type PaperRuntimeSessionCreate,
  type ProposalStageState,
} from "@/client"
import {
  AgentComposerActionIcon,
  AgentHistoryLoading,
} from "@/components/AgentBridge/AgentActivityFeedback"
import { AgentErrorNotice } from "@/components/AgentBridge/AgentErrorNotice"
import { AgentModelControls } from "@/components/AgentBridge/AgentModelControls"
import { AgentRuntimeProgress } from "@/components/AgentBridge/AgentRuntimeProgress"
import {
  type AgentReadingAnchor,
  AgentTranscript,
  type AgentTranscriptHandle,
} from "@/components/AgentBridge/AgentTranscript"
import {
  type AgentDraft,
  canRestoreAgentDraft,
  type OwnedAgentTurn,
  readAgentDraft,
  readAgentDrafts,
  readAgentEditDraft,
  readOwnedAgentTurns,
  writeAgentDraft,
  writeAgentEditDraft,
  writeOwnedAgentTurns,
} from "@/components/AgentBridge/agentDraft"
import {
  agentContentText,
  agentErrorText,
  isUuid,
  workspaceArtifactPath,
} from "@/components/AgentBridge/agentPresentation"
import {
  type PendingAgentSend,
  projectPendingAgentMessages,
  recoverPendingAgentSend,
} from "@/components/AgentBridge/agentSendFeedback"
import { Button } from "@/components/ui/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@/components/ui/item"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Textarea } from "@/components/ui/textarea"
import { useAgentBridge } from "@/hooks/useAgentBridge"
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard"
import { useEmbeddedModelBinding } from "@/hooks/useEmbeddedModelBinding"
import {
  useInvalidatePaperWorkflowStage,
  usePaperRuntimeSession,
} from "@/hooks/usePapers"
import type {
  AgentEvent,
  AgentMessage,
  AgentSendOptions,
} from "@/lib/agentBridge"
import { isNativeAgentCommand } from "@/lib/agentInput"
import {
  type ResearchAgentProgress,
  researchAgentProgressSchema,
} from "@/lib/researchAgentProgress"
import { authFetch } from "@/utils/auth"

import "@/components/AgentBridge/AgentBridge.css"

type PaperWorkflowStage = PaperRuntimeSessionCreate["workflow_stage"]
const SCROLL_TOLERANCE = 2
const INITIAL_HISTORY_PAGES = 3
const INITIAL_HISTORY_VIEWPORTS = 2

const MANUSCRIPT_WRITES = new Set([
  "publish_research_revision",
  "record_reviewer_feedback",
  "propose_region_change",
  "propose_annotation_batch",
])
function manuscriptMutation(name?: string) {
  return (
    !!name && MANUSCRIPT_WRITES.has(name.replace(/^mcp__llm4ad_stage__/, ""))
  )
}

/** Keep an inner result's scroll gesture inside its own scrollable region. */
function consumesUpwardScroll(
  target: EventTarget | null,
  viewport: HTMLElement,
  upward = true,
) {
  let element = target instanceof Element ? target : null
  while (element && element !== viewport) {
    const style = getComputedStyle(element)
    if (
      /^(auto|scroll|overlay)$/.test(style.overflowY) &&
      element.scrollHeight - element.clientHeight > SCROLL_TOLERANCE &&
      ((upward
        ? element.scrollTop > 0
        : element.scrollTop < element.scrollHeight - element.clientHeight) ||
        /^(contain|none)$/.test(style.overscrollBehaviorY))
    )
      return true
    element = element.parentElement
  }
  return false
}

export type PaperConversationState = {
  sessionId: string
  hasMessages: boolean
  isProcessing?: boolean
  editing?: boolean
}

export type PaperAgentRequest = {
  id: string
  prompt: string
  readonly layoutSourceVersionId?: string
}

export type PaperNativeRuntimeProps = {
  workspaceId: string
  autoWorkflow?: boolean
  composerContext?: {
    token: string
    prompt: string
    preview: ReactNode
    placeholder: string
    current: boolean
    verify: () => Promise<boolean>
  }
  discussion?: { token: string; region: PaperRegion; current: boolean }
  onDiscussSelection?: (region: PaperRegion) => void
  onRemoveDiscussion?: (token: string) => void
  onManuscriptChanged?: () => void
  onAgentProgress?: (progress: ResearchAgentProgress) => void
  onConversationState?: (conversation: PaperConversationState) => void
  pendingRequest?: PaperAgentRequest | null
  onRequestAccepted?: (id: string) => void
  onRequestCancelled?: (id: string) => void
  stage: PaperWorkflowStage
  modelReady: boolean
  prerequisiteReady: boolean
  profileKey: string
  artifactPaths: string[]
  stageState?: ProposalStageState
  modelName: string | null
  modelProviderId: string | null
  contextWindowTokens: number
  maxOutputTokens: number
  conversationPreferences: PaperConversationPreferences
  onConfigureModel: () => void
  onConfigurePreferences: () => void
  showProjectContextPrompt?: boolean
  onUploadProjectContext?: () => void
  onSkipProjectContext?: () => void
  onOpenArtifact: (path: string) => void
  arxivIntake?: boolean
  onConversationRewind?: () => void
  headerAction?: ReactNode
  composerAction?: ReactNode
  conversationFirst?: boolean
  guidance?: {
    title: string
    description: string
    examples: string[]
    icon?: ReactNode
    placeholder?: string
    starter?: ReactNode
  }
}

type SenderTurn = {
  turnId: string
  requestId?: string
  phase: "preparing" | "sending" | "accepted"
  cancelRequested: boolean
  retryingUnknown: boolean
}

/** Keep the public wrapper stable while isolating drafts and late events by session. */
export default function PaperNativeRuntime(props: PaperNativeRuntimeProps) {
  const sessionId = `${props.workspaceId.replace(/-/g, "")}-${props.autoWorkflow ? "workflow" : props.stage}`
  return (
    <PaperAgentConversation
      key={`${props.workspaceId}:${sessionId}`}
      {...props}
      sessionId={sessionId}
    />
  )
}

/** Give transient read failures a chance to recover without moving the transcript. */
function usePersistentFailure(failed: boolean, status?: number) {
  const [persistent, setPersistent] = useState(false)
  useEffect(() => {
    if (!failed) {
      setPersistent(false)
      return
    }
    const timer = window.setTimeout(() => setPersistent(true), 1650)
    return () => window.clearTimeout(timer)
  }, [failed])
  return (
    failed &&
    (persistent ||
      (status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429))
  )
}

function PaperAgentConversation({
  workspaceId,
  sessionId,
  autoWorkflow = false,
  composerContext,
  discussion,
  onDiscussSelection,
  onRemoveDiscussion,
  onManuscriptChanged,
  onAgentProgress,
  onConversationState,
  pendingRequest,
  onRequestAccepted,
  onRequestCancelled,
  stage,
  modelReady,
  prerequisiteReady,
  profileKey,
  artifactPaths,
  stageState,
  modelName,
  modelProviderId,
  contextWindowTokens,
  maxOutputTokens,
  conversationPreferences,
  onConfigureModel,
  onConfigurePreferences,
  showProjectContextPrompt = false,
  onUploadProjectContext,
  onSkipProjectContext,
  onOpenArtifact,
  arxivIntake = false,
  onConversationRewind,
  headerAction,
  composerAction,
  conversationFirst = false,
  guidance,
}: PaperNativeRuntimeProps & { sessionId: string }) {
  const { t } = useTranslation()
  const inputId = useId()
  const draftKey = `llm4ad:agent-draft:${workspaceId}:${sessionId}`
  const ownedTurnsKey = `llm4ad:agent-pending-turns:${workspaceId}:${sessionId}`
  const [initialDrafts] = useState(() => readAgentDrafts(draftKey))
  const [draft, setDraft] = useState<AgentDraft>(initialDrafts.composer)
  const draftRef = useRef(draft)
  const [editDraft, setEditDraft] = useState<AgentDraft>(initialDrafts.edit)
  const editDraftRef = useRef(editDraft)
  const [, copyEditDraft] = useCopyToClipboard()
  const mounted = useRef(true)
  const [initialOwnedTurns] = useState(() => readOwnedAgentTurns(ownedTurnsKey))
  const ownedTurns = useRef(initialOwnedTurns)
  const [pendingSend, setPendingSend] = useState<PendingAgentSend | null>(() =>
    recoverPendingAgentSend(initialOwnedTurns),
  )
  const pendingSendRef = useRef(pendingSend)
  pendingSendRef.current = pendingSend
  const clearCommandErrorRef = useRef<(() => void) | undefined>(undefined)
  const recoveryTurnIds = useRef([...initialOwnedTurns.keys()])
  const outcomeReads = useRef(new Map<string, Promise<AgentTurnSnapshot>>())
  const finishedTurns = useRef(new Set<string>())
  const attemptedRequests = useRef(new Map<string, string | null>())
  const preparationRecoveries = useRef(new Set<string>())
  const pendingPreparationError = useRef<{
    scope: string
    error: unknown
  } | null>(null)
  const legacyDraftSeen = useRef(false)
  const sending = useRef<SenderTurn | null>(null)
  const cancellingTurns = useRef(new Set<string>())
  const [submitting, setSubmitting] = useState(false)
  const [senderTurnId, setSenderTurnId] = useState<string | null>(null)
  const [cancelPendingTurn, setCancelPendingTurn] = useState<string | null>(
    null,
  )
  const [localErrorState, setLocalErrorState] = useState<{
    message: string
    code?: "history_changed" | "text_only"
    origin?: "edit"
  } | null>(null)
  const setLocalError = useCallback(
    (
      message: string,
      code?: "history_changed" | "text_only",
      origin?: "edit",
    ) => setLocalErrorState(message ? { message, code, origin } : null),
    [],
  )
  const localError = localErrorState?.message ?? ""
  const [arxivQuery, setArxivQuery] = useState("")
  const [nearBottom, setNearBottom] = useState(true)
  const [canJumpToLatest, setCanJumpToLatest] = useState(false)
  const followBottom = useRef(true)
  const manuallyPaused = useRef(false)
  const lastScrollTop = useRef(0)
  const historyRef = useRef<HTMLDivElement>(null)
  const jumpButtonRef = useRef<HTMLButtonElement>(null)
  const wasAwayFromBottom = useRef(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const historyStartRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<AgentTranscriptHandle>(null)
  const paging = useRef(false)
  const pagingEpoch = useRef(0)
  const pagingAnchor = useRef<AgentReadingAnchor | null>(null)
  const historyPreparation = useRef({ pages: 1, stopped: false })
  const historyTouch = useRef<{ identifier: number; y: number } | null>(null)
  const [loadedOlder, setLoadedOlder] = useState(false)
  const [historySettling, setHistorySettling] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const discussionToken = discussion?.token ?? composerContext?.token
  useEffect(() => {
    if (!discussionToken) return
    const frame = requestAnimationFrame(() =>
      textareaRef.current?.focus({ preventScroll: true }),
    )
    return () => cancelAnimationFrame(frame)
  }, [discussionToken])
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)
  const latestCallbacks = useRef({
    onAgentProgress,
    onConversationState,
    onRemoveDiscussion,
    onManuscriptChanged,
    pendingRequest,
    onRequestAccepted,
    onRequestCancelled,
  })
  latestCallbacks.current = {
    onAgentProgress,
    onConversationState,
    onRemoveDiscussion,
    onManuscriptChanged,
    pendingRequest,
    onRequestAccepted,
    onRequestCancelled,
  }
  const binding = useMemo(
    () => ({
      provider_id: modelProviderId ?? "",
      model_name: modelName ?? "",
      context_window_tokens: contextWindowTokens,
      max_output_tokens: maxOutputTokens,
    }),
    [modelProviderId, modelName, contextWindowTokens, maxOutputTokens],
  )
  const controls = useEmbeddedModelBinding(
    workspaceId,
    binding,
    conversationPreferences,
  )
  const workflowStage = autoWorkflow
    ? ["rebuttal_baseline", "autorebuttal", "ac_summary"].includes(stage)
      ? "rebuttal_baseline"
      : "formatting"
    : stage
  const session = usePaperRuntimeSession(
    workspaceId,
    workflowStage,
    modelReady && (autoWorkflow || prerequisiteReady),
    profileKey,
    autoWorkflow,
  )
  const { mutate: invalidateStage } =
    useInvalidatePaperWorkflowStage(workspaceId)

  const updateDraft = useCallback(
    (text: string, layoutSourceVersionId?: string) => {
      const next: AgentDraft = {
        text,
        stamp: crypto.randomUUID(),
        layoutSourceVersionId,
      }
      draftRef.current = next
      writeAgentDraft(draftKey, next)
      setDraft(next)
      setLocalErrorState((current) =>
        current?.code === "text_only" && current.origin !== "edit"
          ? null
          : current,
      )
      return next
    },
    [draftKey],
  )

  const updateEditDraft = useCallback(
    (
      text: string,
      replaceMessageId?: string,
      expectedHistoryRevision?: number,
    ) => {
      const next: AgentDraft = {
        text,
        stamp: crypto.randomUUID(),
        ...(replaceMessageId ? { replaceMessageId } : {}),
        ...(replaceMessageId && expectedHistoryRevision !== undefined
          ? { expectedHistoryRevision }
          : {}),
      }
      editDraftRef.current = next
      writeAgentEditDraft(draftKey, next)
      setEditDraft(next)
      setLocalErrorState((current) =>
        current?.code === "text_only" && current.origin === "edit"
          ? null
          : current,
      )
      return next
    },
    [draftKey],
  )

  const measureHistoryPosition = useCallback(() => {
    const history = historyRef.current
    if (!history || history.clientHeight === 0) return
    const range = Math.max(0, history.scrollHeight - history.clientHeight)
    const top = Math.max(0, Math.min(range, history.scrollTop))
    const atEnd =
      range <= SCROLL_TOLERANCE ||
      (wasAwayFromBottom.current && range - top <= SCROLL_TOLERANCE)
    const resizingActivity =
      !followBottom.current &&
      atEnd &&
      Array.from(
        history.querySelectorAll('[data-slot="trace-collapsible-content"]'),
      ).some((content) => {
        if (
          !content
            .getAnimations()
            .some((animation) => animation.playState === "running")
        )
          return false
        const naturalHeight =
          content.getAttribute("data-state") === "closed"
            ? 0
            : Number.parseFloat(
                getComputedStyle(content).getPropertyValue(
                  "--radix-collapsible-content-height",
                ),
              ) || content.scrollHeight
        const remainingHeight = Math.max(
          0,
          naturalHeight - content.getBoundingClientRect().height,
        )
        return (
          (contentRef.current?.getBoundingClientRect().height ??
            history.scrollHeight) +
            remainingHeight >
          history.clientHeight + SCROLL_TOLERANCE
        )
      })
    if (
      !paging.current &&
      !transcriptRef.current?.isRestoringAnchor() &&
      !resizingActivity &&
      atEnd
    ) {
      const wasPaused = !followBottom.current
      manuallyPaused.current = false
      followBottom.current = true
      if (wasPaused) transcriptRef.current?.scrollToLatest()
    }
    const remaining = range - Math.max(0, history.scrollTop) > SCROLL_TOLERANCE
    const showJump = !followBottom.current && remaining
    if (!showJump && document.activeElement === jumpButtonRef.current)
      history.focus({ preventScroll: true })
    wasAwayFromBottom.current = remaining
    setNearBottom(followBottom.current)
    setCanJumpToLatest(showJump)
  }, [])

  const pauseFollowing = useCallback(
    (measure = true) => {
      historyPreparation.current.stopped = true
      transcriptRef.current?.retainReadingDisclosures()
      transcriptRef.current?.cancelAnchor()
      manuallyPaused.current = true
      followBottom.current = false
      setNearBottom(false)
      lastScrollTop.current =
        historyRef.current?.scrollTop ?? lastScrollTop.current
      if (measure) {
        measureHistoryPosition()
      }
    },
    [measureHistoryPosition],
  )

  const resumeFollowing = useCallback(
    (focusHistory = false) => {
      transcriptRef.current?.releaseReadingDisclosures()
      transcriptRef.current?.cancelAnchor()
      manuallyPaused.current = false
      followBottom.current = true
      setNearBottom(true)
      const history = historyRef.current
      if (history) {
        pagingAnchor.current = null
        transcriptRef.current?.scrollToLatest()
        lastScrollTop.current = history.scrollTop
        if (focusHistory) history.focus({ preventScroll: true })
      }
      measureHistoryPosition()
    },
    [measureHistoryPosition],
  )

  const beginActivityReading = useCallback(() => {
    const anchor = transcriptRef.current?.captureAnchor()
    pauseFollowing(false)
    if (anchor) transcriptRef.current?.restoreAnchor(anchor)
  }, [pauseFollowing])

  const isFollowingBottom = useCallback(() => followBottom.current, [])
  const rememberProgrammaticScroll = useCallback(() => {
    lastScrollTop.current = historyRef.current?.scrollTop ?? 0
  }, [])
  const capturePagingReading = useCallback(() => {
    if (!paging.current) return
    const epoch = pagingEpoch.current
    requestAnimationFrame(() => {
      if (
        paging.current &&
        epoch === pagingEpoch.current &&
        !followBottom.current
      )
        pagingAnchor.current =
          transcriptRef.current?.captureAnchor() ?? pagingAnchor.current
    })
  }, [])

  const persistOwnedTurns = useCallback(() => {
    writeOwnedAgentTurns(ownedTurnsKey, ownedTurns.current)
  }, [ownedTurnsKey])

  const forgetOwnedTurn = useCallback(
    (turnId: string) => {
      if (ownedTurns.current.delete(turnId)) persistOwnedTurns()
    },
    [persistOwnedTurns],
  )

  // A late ACK or Retry may only settle the exact command it originally claimed.
  const settleRequest = useCallback(
    (turnId: string, outcome: "accepted" | "cancelled") => {
      const { pendingRequest, onRequestAccepted, onRequestCancelled } =
        latestCallbacks.current
      if (
        !pendingRequest ||
        attemptedRequests.current.get(pendingRequest.id) !== turnId
      )
        return
      attemptedRequests.current.set(pendingRequest.id, null)
      if (outcome === "accepted") onRequestAccepted?.(pendingRequest.id)
      else onRequestCancelled?.(pendingRequest.id)
    },
    [],
  )

  const restoreTurn = useCallback(
    (turnId: string, unsent = false) => {
      const owned = ownedTurns.current.get(turnId)
      if (!owned || owned.restored || (!owned.withdrawn && !unsent)) return
      const edit = owned.origin === "edit"
      if (
        unsent &&
        !edit &&
        !owned.fromComposer &&
        !owned.clearedStamp &&
        !draftRef.current.text &&
        draftRef.current.stamp === owned.draftStamp
      )
        owned.clearedStamp = owned.draftStamp
      if (
        canRestoreAgentDraft(
          owned.clearedStamp,
          edit ? editDraftRef.current : draftRef.current,
          edit ? readAgentEditDraft(draftKey) : readAgentDraft(draftKey),
        )
      ) {
        owned.restored = true
        if (edit)
          updateEditDraft(
            owned.text,
            owned.replaceMessageId,
            owned.expectedHistoryRevision,
          )
        else
          updateDraft(
            owned.composerText ?? owned.text,
            owned.layoutSourceVersionId,
          )
        forgetOwnedTurn(turnId)
      }
    },
    [draftKey, updateDraft, updateEditDraft, forgetOwnedTurn],
  )

  const onWithdraw = useCallback(
    (turnId: string, _text: string) => {
      const owned = ownedTurns.current.get(turnId)
      if (!owned) return
      owned.withdrawn = true
      if (
        !owned.clearedStamp &&
        !owned.fromComposer &&
        !draftRef.current.text &&
        draftRef.current.stamp === owned.draftStamp
      )
        owned.clearedStamp = owned.draftStamp
      persistOwnedTurns()
      restoreTurn(turnId)
    },
    [restoreTurn, persistOwnedTurns],
  )

  const manuscriptWrites = useRef(new Set<string>())
  const onEvent = useCallback(
    (event: AgentEvent) => {
      if (latestCallbacks.current.onManuscriptChanged) {
        const writes = manuscriptWrites.current
        if (
          event.type === "tool_start" &&
          manuscriptMutation(event.tool_name)
        ) {
          writes.add(event.tool_use_id)
        } else if (event.type === "tool_end") {
          if (
            (writes.delete(event.tool_use_id) ||
              manuscriptMutation(event.tool_name)) &&
            event.status !== "failed"
          )
            latestCallbacks.current.onManuscriptChanged()
        } else if (event.type === "turn_finished") {
          writes.clear()
          latestCallbacks.current.onManuscriptChanged()
        }
      }
      const acceptedTurnId =
        event.type === "turn_started"
          ? event.turn_id
          : event.type === "message" && event.message.role === "user"
            ? event.turn_id
            : null
      if (acceptedTurnId) {
        const owned = ownedTurns.current.get(acceptedTurnId)
        if (owned) {
          owned.delivery = "accepted"
          if (owned.discussionToken)
            latestCallbacks.current.onRemoveDiscussion?.(owned.discussionToken)
          persistOwnedTurns()
          if (
            pendingSendRef.current?.turnId === acceptedTurnId &&
            pendingSendRef.current.phase === "unconfirmed"
          ) {
            settleRequest(acceptedTurnId, "accepted")
            setLocalError("")
            clearCommandErrorRef.current?.()
          }
          setPendingSend((current) =>
            current?.turnId === acceptedTurnId
              ? { ...current, phase: "accepted" }
              : current,
          )
        }
      }
      if (event.type !== "turn_finished") return
      const turnId = typeof event.turn_id === "string" ? event.turn_id : ""
      finishedTurns.current.add(turnId)
      cancellingTurns.current.delete(turnId)
      if (event.withdrawn) onWithdraw(turnId, event.withdrawn_text ?? "")
      forgetOwnedTurn(turnId)
      if (mounted.current) {
        setPendingSend((current) =>
          current?.turnId === turnId ? null : current,
        )
        setSenderTurnId((current) => (current === turnId ? null : current))
        setCancelPendingTurn((current) => (current === turnId ? null : current))
      }
    },
    [
      forgetOwnedTurn,
      onWithdraw,
      persistOwnedTurns,
      setLocalError,
      settleRequest,
    ],
  )

  const bridge = useAgentBridge({
    workspaceId,
    sessionId,
    enabled: Boolean(workspaceId),
    onEvent,
    onWithdraw,
  })
  clearCommandErrorRef.current = bridge.clearCommandError
  useEffect(() => {
    if (bridge.connected) latestCallbacks.current.onManuscriptChanged?.()
  }, [bridge.connected])
  const activeTurnId = bridge.activeTurn?.turn_id ?? senderTurnId
  const cancelPending =
    cancelPendingTurn === activeTurnId && Boolean(activeTurnId)
  const active = Boolean(activeTurnId)
  const unconfirmedSend = pendingSend?.phase === "unconfirmed"
  const busy = active || submitting || unconfirmedSend
  const locked = busy || controls.modelUpdating || controls.preferencesUpdating
  const editing = Boolean(editDraft.replaceMessageId)
  const transcriptMessages = useMemo(
    () => projectPendingAgentMessages(bridge.messages, pendingSend),
    [bridge.messages, pendingSend],
  )
  useLayoutEffect(() => {
    if (
      !pendingSend ||
      !bridge.messages.some(
        (message) =>
          message.role === "user" &&
          (message.id === pendingSend.turnId ||
            message.turn_id === pendingSend.turnId),
      )
    )
      return
    const owned = ownedTurns.current.get(pendingSend.turnId)
    if (owned) {
      owned.delivery = "accepted"
      if (owned.discussionToken)
        latestCallbacks.current.onRemoveDiscussion?.(owned.discussionToken)
      persistOwnedTurns()
    }
    if (pendingSend.phase === "unconfirmed") {
      settleRequest(pendingSend.turnId, "accepted")
      setLocalError("")
      bridge.clearCommandError?.()
    }
    setPendingSend(null)
  }, [
    bridge.messages,
    bridge.clearCommandError,
    pendingSend,
    persistOwnedTurns,
    setLocalError,
    settleRequest,
  ])
  const editTarget = editDraft.replaceMessageId
    ? bridge.messages.find(
        (message) =>
          message.id === editDraft.replaceMessageId && message.role === "user",
      )
    : undefined
  const inlineEditing = Boolean(editTarget)
  const editNeedsConfirmation = Boolean(
    editDraft.replaceMessageId &&
      editDraft.expectedHistoryRevision === undefined,
  )
  const canSubmit = modelReady && (autoWorkflow || prerequisiteReady) && !locked
  const canSend = canSubmit && !editing
  const canSendDraft =
    canSend &&
    Boolean(draft.text.trim() || composerContext?.prompt) &&
    discussion?.current !== false &&
    composerContext?.current !== false
  const historyReady = !bridge.loading && !bridge.historyError
  const canSaveEdit =
    canSubmit && inlineEditing && historyReady && !editNeedsConfirmation
  const showWelcome = historyReady && !busy && !bridge.messages.length
  const preparationScope = JSON.stringify([
    workspaceId,
    sessionId,
    workflowStage,
    session.runtimeProfileKey,
    autoWorkflow,
  ])

  useEffect(() => {
    const turnId = bridge.activeTurn?.turn_id
    if (
      !turnId ||
      !modelReady ||
      (!autoWorkflow && !prerequisiteReady) ||
      !session.isError ||
      session.isFetching
    )
      return
    const key = JSON.stringify([preparationScope, turnId])
    if (preparationRecoveries.current.has(key)) return
    preparationRecoveries.current.add(key)
    pendingPreparationError.current = {
      scope: preparationScope,
      error: session.error,
    }
    // An accepted turn makes preparation a read-only attachment. Keep the error
    // until this scoped query succeeds, including legacy untyped conflicts.
    void session.refetch({ cancelRefetch: false }).catch(() => {})
  }, [
    bridge.activeTurn?.turn_id,
    modelReady,
    prerequisiteReady,
    autoWorkflow,
    session.isError,
    session.isFetching,
    session.error,
    session.refetch,
    preparationScope,
  ])

  useEffect(() => {
    pagingEpoch.current = bridge.historyRevision
    paging.current = false
    pagingAnchor.current = null
    historyPreparation.current = { pages: 1, stopped: false }
    setLoadedOlder(false)
    setHistorySettling(false)
  }, [bridge.historyRevision])

  const loadOlder = useCallback(
    async (retry = false, intent: "reader" | "prepare" = "reader") => {
      if (intent === "reader") {
        historyPreparation.current.stopped = true
        if (paging.current && followBottom.current) {
          pagingAnchor.current = transcriptRef.current?.captureAnchor() ?? null
          pauseFollowing(false)
          setNearBottom(false)
        }
      }
      if (paging.current || bridge.loadingOlder || (!retry && !bridge.hasMore))
        return
      if (
        intent === "prepare" &&
        (historyPreparation.current.stopped ||
          !followBottom.current ||
          historyPreparation.current.pages >= INITIAL_HISTORY_PAGES)
      )
        return
      if (intent === "prepare") historyPreparation.current.pages++
      paging.current = true
      setHistorySettling(true)
      const epoch = pagingEpoch.current
      pagingAnchor.current =
        intent === "prepare"
          ? null
          : (transcriptRef.current?.captureAnchor() ?? null)
      if (intent === "reader") {
        pauseFollowing(false)
        setNearBottom(false)
      }
      if (pagingAnchor.current)
        transcriptRef.current?.restoreAnchor(pagingAnchor.current)
      try {
        if (retry) await bridge.retryHistory()
        else await bridge.loadOlder()
        if (mounted.current && epoch === pagingEpoch.current)
          setLoadedOlder(true)
      } catch {
        // The history operation owns its error and exact retry cursor.
      } finally {
        if (epoch === pagingEpoch.current) {
          requestAnimationFrame(() => {
            if (epoch !== pagingEpoch.current) return
            const anchor = pagingAnchor.current
            if (mounted.current && !followBottom.current && anchor)
              transcriptRef.current?.restoreAnchor(anchor)
            else if (
              mounted.current &&
              intent === "prepare" &&
              followBottom.current
            )
              transcriptRef.current?.scrollToLatest()
            pagingAnchor.current = null
            paging.current = false
            if (mounted.current) measureHistoryPosition()
            if (mounted.current) setHistorySettling(false)
          })
        }
      }
    },
    [
      bridge.loadingOlder,
      bridge.hasMore,
      bridge.retryHistory,
      bridge.loadOlder,
      pauseFollowing,
      measureHistoryPosition,
    ],
  )

  useEffect(() => {
    const viewport = historyRef.current
    const content = contentRef.current
    if (
      !viewport ||
      !content ||
      !nearBottom ||
      historySettling ||
      bridge.loading ||
      bridge.loadingOlder ||
      bridge.historyError ||
      bridge.messages.length === 0 ||
      !bridge.hasMore
    )
      return
    let frame = 0
    let disposed = false
    const prepare = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (
          disposed ||
          !mounted.current ||
          bridge.historyRevision !== pagingEpoch.current ||
          paging.current ||
          historyPreparation.current.stopped ||
          historyPreparation.current.pages >= INITIAL_HISTORY_PAGES ||
          !followBottom.current ||
          viewport.clientHeight <= 0
        )
          return
        if (
          viewport.scrollHeight <
          viewport.clientHeight * INITIAL_HISTORY_VIEWPORTS
        )
          void loadOlder(false, "prepare")
      })
    }
    const observer = new ResizeObserver(prepare)
    observer.observe(viewport)
    observer.observe(content)
    prepare()
    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [
    bridge.loading,
    bridge.loadingOlder,
    bridge.historyError,
    bridge.hasMore,
    bridge.messages.length,
    bridge.historyRevision,
    nearBottom,
    historySettling,
    loadOlder,
  ])

  useEffect(() => {
    const marker = historyStartRef.current
    const viewport = historyRef.current
    if (
      !marker ||
      !viewport ||
      nearBottom ||
      historySettling ||
      bridge.loading ||
      bridge.loadingOlder ||
      bridge.historyError ||
      !bridge.hasMore
    )
      return
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries.some((entry) => entry.isIntersecting) &&
          !followBottom.current &&
          viewport.scrollHeight - viewport.clientHeight > SCROLL_TOLERANCE &&
          !marker.contains(document.activeElement)
        )
          void loadOlder()
      },
      { root: viewport, rootMargin: "160px 0px 0px" },
    )
    observer.observe(marker)
    return () => observer.disconnect()
  }, [
    bridge.loading,
    bridge.loadingOlder,
    bridge.historyError,
    bridge.hasMore,
    nearBottom,
    historySettling,
    loadOlder,
  ])

  useEffect(() => {
    if (legacyDraftSeen.current || !bridge.legacyDraft) return
    legacyDraftSeen.current = true
    if (editDraftRef.current.stamp !== "initial") return
    const current = draftRef.current
    if (
      current.stamp === "initial" &&
      !current.text &&
      readAgentDraft(draftKey).stamp === "initial"
    )
      updateDraft(bridge.legacyDraft)
  }, [bridge.legacyDraft, draftKey, updateDraft])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let disposed = false
    for (const turnId of recoveryTurnIds.current) {
      if (!ownedTurns.current.has(turnId)) continue
      let read = outcomeReads.current.get(turnId)
      if (!read) {
        read = Promise.resolve(
          Llm4AdAgentBridgeService.getAgentTurn({
            workspaceId,
            sessionId,
            turnId,
          }),
        )
        outcomeReads.current.set(turnId, read)
      }
      void read
        .then((outcome) => {
          if (
            disposed ||
            !mounted.current ||
            outcome.turn_id !== turnId ||
            !ownedTurns.current.has(turnId)
          )
            return
          if (outcome.withdrawn === true) {
            finishedTurns.current.add(turnId)
            onWithdraw(turnId, outcome.withdrawn_text ?? "")
            forgetOwnedTurn(turnId)
            setPendingSend((current) =>
              current?.turnId === turnId ? null : current,
            )
          } else if (
            ["completed", "failed", "cancelled"].includes(outcome.state)
          ) {
            finishedTurns.current.add(turnId)
            forgetOwnedTurn(turnId)
            setPendingSend((current) =>
              current?.turnId === turnId
                ? { ...current, phase: "accepted" }
                : current,
            )
            bridge.retryConnection()
          } else {
            const owned = ownedTurns.current.get(turnId)
            if (owned) owned.delivery = "accepted"
            persistOwnedTurns()
            setPendingSend((current) =>
              current?.turnId === turnId
                ? { ...current, phase: "accepted" }
                : current,
            )
            setSenderTurnId(turnId)
            bridge.retryConnection()
          }
        })
        .catch((cause) => {
          if (disposed || !mounted.current) return
          const owned = ownedTurns.current.get(turnId)
          if (
            !owned ||
            owned.origin === "edit" ||
            !owned.delivery ||
            owned.delivery === "accepted"
          )
            return
          const status =
            cause && typeof cause === "object" && "status" in cause
              ? cause.status
              : undefined
          if (owned.delivery === "preparing" && status === 404) {
            restoreTurn(turnId, true)
            forgetOwnedTurn(turnId)
            setPendingSend((current) =>
              current?.turnId === turnId ? null : current,
            )
          } else {
            owned.delivery = "unconfirmed"
            persistOwnedTurns()
            setPendingSend((current) =>
              current?.turnId === turnId
                ? { ...current, phase: "unconfirmed" }
                : current,
            )
            setLocalError(t("agentBridge.sendFeedback.unconfirmed"))
          }
        })
    }
    return () => {
      disposed = true
    }
  }, [
    workspaceId,
    sessionId,
    onWithdraw,
    forgetOwnedTurn,
    restoreTurn,
    persistOwnedTurns,
    bridge.retryConnection,
    setLocalError,
    t,
  ])

  useLayoutEffect(() => {
    if (!historyReady && !bridge.hasMessages && !busy) return
    latestCallbacks.current.onConversationState?.({
      sessionId,
      hasMessages: bridge.hasMessages,
      isProcessing: busy,
      editing,
    })
  }, [sessionId, historyReady, bridge.hasMessages, busy, editing])

  useEffect(() => {
    if (!autoWorkflow) return
    let disposed = false
    let refreshing = false
    const refresh = async () => {
      if (disposed || refreshing) return
      refreshing = true
      try {
        const response = await authFetch(
          `${import.meta.env.VITE_API_URL || ""}/api/v1/llm4ad/papers/workspaces/${workspaceId}/runtime-progress`,
        )
        if (!response.ok) return
        const snapshot = await response.json()
        const progress = researchAgentProgressSchema.safeParse(
          snapshot.progress,
        )
        if (
          !disposed &&
          progress.success &&
          progress.data.sessionId === sessionId
        )
          latestCallbacks.current.onAgentProgress?.(progress.data)
      } catch {
        // The next read refreshes scientific progress without sending a model request.
      } finally {
        refreshing = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 2000)
    const onFocus = () => {
      if (document.visibilityState === "visible") void refresh()
    }
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    return () => {
      disposed = true
      window.clearInterval(timer)
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
    }
  }, [workspaceId, sessionId, autoWorkflow])

  useEffect(() => {
    const content = contentRef.current
    const history = historyRef.current
    if (!content || !history) return
    const observer = new ResizeObserver(() => measureHistoryPosition())
    let animationFrame: number | undefined
    const settleActivity = (event: AnimationEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.matches('[data-slot="trace-collapsible-content"]')
      )
        return
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame)
      animationFrame = requestAnimationFrame(() => measureHistoryPosition())
    }
    observer.observe(content)
    observer.observe(history)
    history.addEventListener("animationend", settleActivity)
    history.addEventListener("animationcancel", settleActivity)
    return () => {
      observer.disconnect()
      history.removeEventListener("animationend", settleActivity)
      history.removeEventListener("animationcancel", settleActivity)
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame)
    }
  }, [measureHistoryPosition])

  useEffect(() => {
    if (CSS.supports("field-sizing", "content")) return
    for (const [input, text] of [
      [textareaRef.current, draft.text],
      [editTextareaRef.current, editDraft.text],
    ] as const) {
      if (!input || input.value !== text) continue
      input.style.height = "auto"
      input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.3)}px`
    }
  }, [draft.text, editDraft.text])

  const cancelExactTurn = useCallback(
    async (turnId: string) => {
      if (
        finishedTurns.current.has(turnId) ||
        cancellingTurns.current.has(turnId)
      )
        return
      cancellingTurns.current.add(turnId)
      setCancelPendingTurn(turnId)
      let confirmed = false
      try {
        const result = await bridge.cancel(turnId)
        confirmed = result.cancelled === true
        if (mounted.current && result.cancelled !== true)
          setCancelPendingTurn((current) =>
            current === turnId ? null : current,
          )
      } catch (cause) {
        if (mounted.current) {
          setCancelPendingTurn((current) =>
            current === turnId ? null : current,
          )
          setLocalError(agentErrorText(cause))
        }
      } finally {
        if (!confirmed) cancellingTurns.current.delete(turnId)
      }
    },
    [bridge.cancel, setLocalError],
  )

  useEffect(() => {
    if (
      cancelPendingTurn &&
      bridge.activeTurn?.turn_id === cancelPendingTurn &&
      bridge.activeTurn.state !== "cancelling"
    )
      void cancelExactTurn(cancelPendingTurn)
  }, [cancelPendingTurn, bridge.activeTurn, cancelExactTurn])

  const submit = useCallback(
    async (
      composerText: string,
      options: AgentSendOptions & {
        requestId?: string
        fromComposer?: boolean
      } = {},
    ) => {
      // Only a deliberate send from this composer may consume its attachments.
      const manual = options.fromComposer && !options.replaceMessageId && !options.turnId
      const attachment = manual ? composerContext : undefined
      if (
        (!composerText.trim() && !attachment?.prompt) ||
        attachment?.current === false ||
        sending.current ||
        activeTurnId ||
        (unconfirmedSend && options.turnId !== pendingSend?.turnId) ||
        !modelReady ||
        (!autoWorkflow && !prerequisiteReady)
      )
        return
      const edit = Boolean(options.replaceMessageId)
      if (!edit && editDraftRef.current.replaceMessageId) return
      if (isNativeAgentCommand(composerText)) {
        setLocalError(
          t("agentBridge.textOnly"),
          "text_only",
          edit ? "edit" : undefined,
        )
        return
      }
      if (
        options.replaceMessageId &&
        (!Number.isSafeInteger(options.expectedHistoryRevision) ||
          (options.expectedHistoryRevision ?? -1) < 0)
      ) {
        setLocalError(
          t("agentBridge.elements.editConfirmationRequired"),
          undefined,
          "edit",
        )
        return
      }
      const turnId = options.turnId ?? crypto.randomUUID()
      const currentDraft = edit ? editDraftRef.current : draftRef.current
      const retryOwned = options.turnId
        ? ownedTurns.current.get(options.turnId)
        : undefined
      const retryingUnknown = Boolean(
        retryOwned?.delivery === "unconfirmed" &&
          retryOwned.text === composerText &&
          retryOwned.origin !== "edit" &&
          !edit,
      )
      const reference = manual ? discussion : undefined
      if (reference && !reference.current) return
      const text = reference
        ? t("paper.rebuttalPane.prompt", {
            id: reference.region.id,
            revision: reference.region.revision,
            question: composerText,
            interpolation: { escapeValue: false },
          })
        : attachment
          ? [attachment.prompt, composerText].filter((part) => part.trim()).join("\n\n")
          : composerText
      const token = reference?.token ?? attachment?.token
      const owned: OwnedAgentTurn = retryingUnknown
        ? retryOwned!
        : {
            text,
            ...(token ? { composerText, discussionToken: token } : {}),
            draftStamp: currentDraft.stamp,
            withdrawn: false,
            restored: false,
            fromComposer: options.fromComposer ?? false,
            origin: edit ? "edit" : "composer",
            delivery: "preparing",
            createdAt: new Date().toISOString(),
            ...(edit
              ? {
                  replaceMessageId: options.replaceMessageId,
                  expectedHistoryRevision: options.expectedHistoryRevision,
                }
              : { layoutSourceVersionId: options.layoutSourceVersionId }),
          }
      ownedTurns.current.set(turnId, owned)
      persistOwnedTurns()
      if (!edit) {
        setPendingSend({
          turnId,
          text,
          createdAt: owned.createdAt ?? new Date().toISOString(),
          phase: "preparing",
        })
        if (
          owned.fromComposer &&
          !owned.clearedStamp &&
          draftRef.current.stamp === owned.draftStamp
        ) {
          owned.clearedStamp = updateDraft("").stamp
          persistOwnedTurns()
        }
      }
      if (!edit) resumeFollowing()
      const sender: SenderTurn = {
        turnId,
        requestId: options.requestId,
        phase: "preparing",
        cancelRequested: false,
        retryingUnknown,
      }
      sending.current = sender
      setSenderTurnId(turnId)
      setSubmitting(true)
      setLocalError("")
      bridge.clearCommandError?.()
      try {
        // Reconfigure from the saved workspace binding before every accepted send.
        await session.refetch({ cancelRefetch: false, throwOnError: true })
        if (!mounted.current || sender.cancelRequested) return
        if (attachment) {
          const current = await attachment.verify()
          if (!mounted.current || sender.cancelRequested) return
          if (!current) {
            restoreTurn(turnId, true)
            forgetOwnedTurn(turnId)
            setPendingSend((pending) => pending?.turnId === turnId ? null : pending)
            return
          }
        }
        sender.phase = "sending"
        owned.delivery = "sending"
        persistOwnedTurns()
        if (!edit)
          setPendingSend((current) =>
            current?.turnId === turnId
              ? { ...current, phase: "sending" }
              : current,
          )
        const accepted = await bridge.send(text, {
          turnId,
          layoutSourceVersionId: owned.layoutSourceVersionId,
          ...(options.replaceMessageId
            ? {
                replaceMessageId: options.replaceMessageId,
                expectedHistoryRevision: options.expectedHistoryRevision,
              }
            : {}),
        })
        if (!mounted.current) return
        sender.phase = "accepted"
        owned.delivery = "accepted"
        if (!edit)
          setPendingSend((current) =>
            current?.turnId === turnId
              ? { ...current, phase: "accepted" }
              : current,
          )
        if (owned.discussionToken)
          latestCallbacks.current.onRemoveDiscussion?.(owned.discussionToken)
        settleRequest(turnId, "accepted")
        if (
          owned.fromComposer &&
          (edit ? editDraftRef.current : draftRef.current).stamp ===
            owned.draftStamp &&
          !owned.withdrawn
        )
          owned.clearedStamp = (
            edit ? updateEditDraft("") : updateDraft("")
          ).stamp
        else if (
          !owned.fromComposer &&
          !draftRef.current.text &&
          draftRef.current.stamp === owned.draftStamp
        )
          owned.clearedStamp = draftRef.current.stamp
        persistOwnedTurns()
        restoreTurn(turnId)
        if (
          sender.cancelRequested &&
          !finishedTurns.current.has(accepted.turn_id)
        )
          await cancelExactTurn(accepted.turn_id)
        if (options.replaceMessageId) {
          if (onConversationRewind) onConversationRewind()
          else
            invalidateStage({
              workflow_stage: workflowStage,
              expected_iteration: autoWorkflow
                ? undefined
                : stageState?.iteration,
            })
        }
        // A later HTTP acceptance must respect reading that began after Send.
        if (followBottom.current) resumeFollowing()
      } catch (cause) {
        const status =
          cause && typeof cause === "object" && "status" in cause
            ? cause.status
            : undefined
        const refused =
          sender.phase === "sending" &&
          typeof status === "number" &&
          status >= 400 &&
          status < 500
        const unsent = sender.phase === "preparing" && !retryingUnknown
        const uncertain =
          !edit &&
          !refused &&
          !unsent &&
          ownedTurns.current.has(turnId) &&
          !finishedTurns.current.has(turnId)
        if (refused || unsent) {
          if (
            owned.layoutSourceVersionId ||
            options.requestId?.startsWith("rebuttal-guide:")
          )
            settleRequest(turnId, "cancelled")
          if (owned.delivery !== "accepted") restoreTurn(turnId, true)
          forgetOwnedTurn(turnId)
          setPendingSend((current) =>
            current?.turnId === turnId ? null : current,
          )
        } else if (uncertain) {
          owned.delivery = "unconfirmed"
          persistOwnedTurns()
          setPendingSend((current) =>
            current?.turnId === turnId
              ? { ...current, phase: "unconfirmed" }
              : current,
          )
        }
        const detail =
          cause && typeof cause === "object" && "body" in cause
            ? (cause.body as { detail?: { code?: string } })?.detail
            : null
        if (
          detail?.code === "HISTORY_REVISION_MISMATCH" ||
          detail?.code === "NATIVE_COMMAND_NOT_ALLOWED"
        )
          forgetOwnedTurn(turnId)
        if (detail?.code === "NATIVE_COMMAND_NOT_ALLOWED")
          bridge.clearCommandError?.()
        if (mounted.current && !sender.cancelRequested)
          setLocalError(
            uncertain
              ? t("agentBridge.sendFeedback.unconfirmed")
              : detail?.code === "NATIVE_COMMAND_NOT_ALLOWED"
                ? t("agentBridge.textOnly")
                : agentErrorText(cause) || t("agentBridge.sendFailed"),
            detail?.code === "HISTORY_REVISION_MISMATCH"
              ? "history_changed"
              : detail?.code === "NATIVE_COMMAND_NOT_ALLOWED"
                ? "text_only"
                : undefined,
            edit ? "edit" : undefined,
          )
      } finally {
        if (sending.current === sender) {
          sending.current = null
          if (mounted.current) {
            setSubmitting(false)
            setSenderTurnId((current) => (current === turnId ? null : current))
          }
        }
      }
    },
    [
      activeTurnId,
      unconfirmedSend,
      pendingSend?.turnId,
      modelReady,
      autoWorkflow,
      prerequisiteReady,
      bridge.send,
      composerContext,
      discussion,
      bridge.clearCommandError,
      cancelExactTurn,
      session.refetch,
      updateDraft,
      updateEditDraft,
      resumeFollowing,
      restoreTurn,
      persistOwnedTurns,
      forgetOwnedTurn,
      settleRequest,
      onConversationRewind,
      invalidateStage,
      workflowStage,
      stageState?.iteration,
      t,
      setLocalError,
    ],
  )

  useEffect(() => {
    if (
      !pendingRequest ||
      !canSend ||
      attemptedRequests.current.has(pendingRequest.id)
    )
      return
    const turnId = isUuid(pendingRequest.id)
      ? pendingRequest.id
      : crypto.randomUUID()
    attemptedRequests.current.set(pendingRequest.id, turnId)
    void submit(pendingRequest.prompt, {
      requestId: pendingRequest.id,
      layoutSourceVersionId: pendingRequest.layoutSourceVersionId,
      turnId,
    })
  }, [pendingRequest, canSend, submit])

  const stop = async () => {
    if (
      !activeTurnId ||
      cancelPending ||
      bridge.activeTurn?.state === "cancelling"
    )
      return
    const sender = sending.current
    setLocalError("")
    if (sender) {
      sender.cancelRequested = true
      if (
        bridge.activeTurn?.turn_id === sender.turnId ||
        ownedTurns.current.get(sender.turnId)?.delivery === "accepted"
      ) {
        await cancelExactTurn(sender.turnId)
        return
      }
      if (sender.phase === "preparing") {
        sending.current = null
        setSenderTurnId(null)
        setSubmitting(false)
        if (sender.requestId)
          latestCallbacks.current.onRequestCancelled?.(sender.requestId)
        if (sender.retryingUnknown) {
          setPendingSend((current) =>
            current?.turnId === sender.turnId
              ? { ...current, phase: "unconfirmed" }
              : current,
          )
          setLocalError(t("agentBridge.sendFeedback.unconfirmed"))
        } else {
          restoreTurn(sender.turnId, true)
          setPendingSend((current) =>
            current?.turnId === sender.turnId ? null : current,
          )
          forgetOwnedTurn(sender.turnId)
        }
        return
      }
      if (sender.phase === "sending") {
        setCancelPendingTurn(sender.turnId)
        return
      }
    }
    await cancelExactTurn(activeTurnId)
  }
  const editMessage = (message: AgentMessage) => {
    if (locked || editing) return
    beginActivityReading()
    setLocalError("")
    bridge.clearCommandError?.()
    updateEditDraft(
      agentContentText(message.content),
      message.id,
      bridge.historyRevision,
    )
  }
  useLayoutEffect(() => {
    if (inlineEditing) editTextareaRef.current?.focus({ preventScroll: true })
  }, [inlineEditing])
  const stageTitle =
    guidance?.title ??
    (autoWorkflow
      ? t("paper.agentProgress.coordinator")
      : t(`paper.workflow.stage.${stage}`))
  const stageDescription =
    guidance?.description ??
    (autoWorkflow
      ? t("paper.agentProgress.description")
      : t(`paper.workflow.stage.${stage}Hint`))
  const translatedExamples =
    guidance?.examples ??
    t(
      autoWorkflow
        ? `paper.agentProgress.${["rebuttal_baseline", "autorebuttal", "ac_summary"].includes(stage) ? "rebuttalExamples" : "proposalExamples"}`
        : `paper.workflow.stage.${stage}Examples`,
      { returnObjects: true },
    )
  const hasDesignDraft = stage === "autodesign" && Boolean(draft.text || composerContext)
  const stageExamples = !hasDesignDraft && Array.isArray(translatedExamples)
    ? translatedExamples.filter(
        (example): example is string => typeof example === "string",
      )
    : []
  const showRevisionSummary =
    stageState?.status === "needs_revision" &&
    !autoWorkflow &&
    stage !== "autorebuttal"
  const revisionTitle = t(
    stage === "rebuttal_baseline"
      ? "paper.runtime.rebuttalBaselineRevisionRequired"
      : "paper.runtime.revisionRequired",
  )
  const stopping = cancelPending || bridge.activeTurn?.state === "cancelling"
  const preparationFailure = session.isError
    ? session.error
    : session.isFetching &&
        (session.isPending || session.isPlaceholderData) &&
        pendingPreparationError.current?.scope === preparationScope
      ? pendingPreparationError.current.error
      : null
  const showPreparationError = usePersistentFailure(
    Boolean(preparationFailure),
    preparationFailure instanceof ApiError
      ? preparationFailure.status
      : undefined,
  )
  const preparationError = showPreparationError
    ? agentErrorText(preparationFailure)
    : ""
  const editError = localErrorState?.origin === "edit" ? localError : ""
  const composerInputError =
    localErrorState?.code === "text_only" && localErrorState.origin !== "edit"
      ? localError
      : ""
  const editInputError =
    localErrorState?.code === "text_only" && localErrorState.origin === "edit"
      ? localError
      : ""
  const editErrorNotice = editError ? (
    editInputError ? (
      <p
        id={`${inputId}-edit-error`}
        role="alert"
        className="px-1 text-sm text-destructive"
      >
        {editInputError}
      </p>
    ) : (
      <AgentErrorNotice
        operation="command"
        source="platform"
        technicalDetail={editError}
        explanation={
          localErrorState?.code === "history_changed"
            ? t("agentBridge.elements.historyChanged")
            : undefined
        }
      />
    )
  ) : null
  const commandError =
    editError || composerInputError
      ? ""
      : localError || agentErrorText(bridge.commandError)
  const showHistoryError = usePersistentFailure(
    Boolean(bridge.historyError),
    bridge.historyStatus,
  )
  const showConnectionError = usePersistentFailure(
    Boolean(bridge.connectionError) && !bridge.resumingStream,
    bridge.connectionStatus,
  )
  const historyNotice =
    showHistoryError && !commandError && !editError && !composerInputError
  // Each visible action belongs to exactly one failure. A read must never replay a command.
  const notice = commandError
    ? { operation: "command" as const, message: commandError }
    : bridge.historyError || editError || composerInputError
      ? null
      : bridge.connectionError
        ? showConnectionError
          ? {
              operation: "connection" as const,
              message: agentErrorText(bridge.connectionError),
            }
          : null
        : preparationError
          ? { operation: "session" as const, message: preparationError }
          : null
  const openArtifact = useCallback(
    (path: string) => {
      const valid = workspaceArtifactPath(path)
      if (valid) onOpenArtifact(valid)
    },
    [onOpenArtifact],
  )

  const composerPanel = (
    <InputGroup className="agent-composer-panel rounded-2xl">
      <div className="agent-composer-input">
        <label htmlFor={inputId} className="sr-only">
          {t("agentBridge.composer.label")}
        </label>
        <InputGroupTextarea
          ref={textareaRef}
          id={inputId}
          form={`${inputId}-form`}
          value={draft.text}
          rows={2}
          className="agent-textarea"
          placeholder={
            composerContext?.placeholder ??
            guidance?.placeholder ??
            t("agentBridge.composer.placeholder")
          }
          aria-invalid={Boolean(composerInputError) || undefined}
          aria-describedby={
            composerInputError ? `${inputId}-command-error` : undefined
          }
          onChange={(event) => updateDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (canSend) event.currentTarget.form?.requestSubmit()
          }}
        />
      </div>
      <InputGroupAddon align="block-end" className="agent-composer-actions">
        <AgentModelControls
          controls={controls}
          disabled={busy || editing}
          onConfigureModel={onConfigureModel}
          onConfigurePreferences={onConfigurePreferences}
          action={composerAction}
        />
        {activeTurnId ? (
          <InputGroupButton
            type="button"
            variant="destructive"
            className="agent-stop rounded-full"
            size="icon-sm"
            aria-label={t("agentBridge.stop")}
            title={t(stopping ? "agentBridge.stopping" : "agentBridge.stop")}
            disabled={stopping}
            onClick={(event) => {
              event.preventDefault()
              void stop()
            }}
          >
            <AgentComposerActionIcon state={stopping ? "stopping" : "stop"} />
          </InputGroupButton>
        ) : (
          <InputGroupButton
            type="submit"
            variant="default"
            size="icon-sm"
            className="agent-send rounded-full"
            disabled={!canSendDraft}
            aria-label={t("agentBridge.send")}
          >
            <AgentComposerActionIcon state={submitting ? "sending" : "send"} />
          </InputGroupButton>
        )}
      </InputGroupAddon>
    </InputGroup>
  )

  const cancelEdit = () => {
    if (busy) return
    beginActivityReading()
    updateEditDraft("")
    setLocalError("")
    bridge.clearCommandError?.()
  }
  const editingContent = (
    <form
      className="agent-inline-editor"
      data-agent-inline-editor=""
      aria-label={t("agentBridge.inlineEdit.label")}
      onSubmit={(event) => {
        event.preventDefault()
        if (canSaveEdit && localErrorState?.code !== "history_changed")
          void submit(editDraftRef.current.text, {
            fromComposer: true,
            replaceMessageId: editDraftRef.current.replaceMessageId,
            expectedHistoryRevision:
              editDraftRef.current.expectedHistoryRevision,
          })
      }}
    >
      <InputGroup className="agent-composer-panel">
        <div className="agent-composer-input">
          <label htmlFor={`${inputId}-edit`} className="sr-only">
            {t("agentBridge.inlineEdit.label")}
          </label>
          <InputGroupTextarea
            ref={editTextareaRef}
            id={`${inputId}-edit`}
            value={editDraft.text}
            rows={3}
            className="agent-textarea"
            aria-invalid={Boolean(editInputError) || undefined}
            aria-describedby={
              editInputError ? `${inputId}-edit-error` : undefined
            }
            onChange={(event) =>
              updateEditDraft(
                event.target.value,
                editDraftRef.current.replaceMessageId,
                editDraftRef.current.expectedHistoryRevision,
              )
            }
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing ||
                event.keyCode === 229
              )
                return
              event.preventDefault()
              if (canSaveEdit) event.currentTarget.form?.requestSubmit()
            }}
          />
        </div>
      </InputGroup>
      {editErrorNotice}
      {(editNeedsConfirmation ||
        localErrorState?.code === "history_changed") && (
        <div className="agent-inline-editor-confirm">
          <p>{t("agentBridge.elements.editConfirmationRequired")}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={locked || !historyReady}
            onClick={() => {
              updateEditDraft(
                editDraftRef.current.text,
                editDraftRef.current.replaceMessageId,
                bridge.historyRevision,
              )
              setLocalError("")
              bridge.clearCommandError?.()
            }}
          >
            {t("agentBridge.elements.confirmEdit")}
          </Button>
        </div>
      )}
      <div className="agent-inline-editor-actions">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={cancelEdit}
        >
          {t("agentBridge.inlineEdit.cancel")}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={
            !canSaveEdit ||
            !editDraft.text.trim() ||
            localErrorState?.code === "history_changed"
          }
        >
          {submitting &&
            sending.current &&
            ownedTurns.current.get(sending.current.turnId)?.origin ===
              "edit" && <Loader2 className="animate-spin" aria-hidden="true" />}
          {t("agentBridge.inlineEdit.save")}
        </Button>
      </div>
    </form>
  )

  const editRecovery =
    editing && !inlineEditing && historyReady ? (
      <Item
        variant="outline"
        size="sm"
        className="agent-edit-recovery"
        data-agent-edit-recovery=""
      >
        <ItemContent>
          <ItemTitle>{t("agentBridge.inlineEdit.missingTitle")}</ItemTitle>
          <ItemDescription>
            {t("agentBridge.inlineEdit.missingDescription")}
          </ItemDescription>
          {editErrorNotice}
          <p className="agent-edit-recovery-text">{editDraft.text}</p>
        </ItemContent>
        <ItemActions>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void copyEditDraft(editDraft.text)}
          >
            {t("agentBridge.inlineEdit.copy")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={cancelEdit}
          >
            {t("agentBridge.inlineEdit.cancel")}
          </Button>
        </ItemActions>
      </Item>
    ) : null

  return (
    <section
      className="agent-bridge"
      data-testid="agent-bridge"
      data-state={busy ? (stopping ? "cancelling" : "running") : "idle"}
    >
      {(!conversationFirst || headerAction || showRevisionSummary) && (
        <header className="agent-header">
          {!conversationFirst && (
            <div className="min-w-0 flex-1">
              <h2>{stageTitle}</h2>
              <p>{stageDescription}</p>
            </div>
          )}
          <div className="agent-header-actions">
            {headerAction}
            {showRevisionSummary && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button type="button" size="sm" variant="outline">
                    <AlertTriangle aria-hidden="true" />
                    {revisionTitle}
                    <span className="sr-only">
                      {t("paper.runtime.revisionDetails")}
                    </span>
                  </Button>
                </PopoverTrigger>
                <PopoverContent
                  align="end"
                  className="max-h-[70dvh] w-96 overflow-y-auto"
                >
                  <h3 className="font-semibold">{revisionTitle}</h3>
                  {stageState.summary && (
                    <p className="my-3 whitespace-pre-wrap text-sm">
                      {stageState.summary}
                    </p>
                  )}
                  <ul className="flex list-disc flex-col gap-2 pl-4 text-sm">
                    {stageState.findings?.map((finding, index) => (
                      <li key={`${index}-${finding}`}>{finding}</li>
                    ))}
                  </ul>
                </PopoverContent>
              </Popover>
            )}
            {!conversationFirst && artifactPaths.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => openArtifact(artifactPaths[0])}
              >
                <FileCheck2 aria-hidden="true" />
                {t("paper.runtime.artifactCount", {
                  count: artifactPaths.length,
                })}
              </Button>
            )}
          </div>
        </header>
      )}
      <div className="agent-history-wrap">
        <div
          ref={historyRef}
          className="agent-history"
          role="log"
          aria-label={t("agentBridge.history.label")}
          aria-live="off"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable conversation supports keyboard navigation.
          tabIndex={0}
          onWheelCapture={(event) => {
            const viewport = event.currentTarget
            const fits =
              viewport.scrollHeight - viewport.clientHeight <= SCROLL_TOLERANCE
            const nested = consumesUpwardScroll(
              event.target,
              viewport,
              event.deltaY <= 0,
            )
            if (nested)
              transcriptRef.current?.retainReadingDisclosures(event.target)
            if (
              !nested &&
              event.deltaY < 0 &&
              (event.deltaMode !== 0 ||
                Math.abs(event.deltaY) > SCROLL_TOLERANCE) &&
              viewport.scrollTop <= 160 &&
              bridge.hasMore &&
              !bridge.historyError
            )
              void loadOlder()
            if (
              fits ||
              nested ||
              (event.deltaMode === 0 &&
                Math.abs(event.deltaY) <= SCROLL_TOLERANCE) ||
              (event.deltaY >= 0 && followBottom.current) ||
              (event.deltaY < 0 &&
                followBottom.current &&
                viewport.scrollTop <= SCROLL_TOLERANCE &&
                !bridge.hasMore &&
                !paging.current)
            ) {
              event.stopPropagation()
              return
            }
            if (event.deltaY < 0 && viewport.scrollTop > 0) pauseFollowing()
            capturePagingReading()
          }}
          onTouchStartCapture={(event) => {
            transcriptRef.current?.retainReadingDisclosures(event.target)
            transcriptRef.current?.cancelAnchor()
            const touch = event.touches.length === 1 ? event.touches[0] : null
            historyTouch.current = touch
              ? { identifier: touch.identifier, y: touch.clientY }
              : null
          }}
          onTouchMoveCapture={(event) => {
            const viewport = event.currentTarget
            const previous = historyTouch.current
            const touch =
              event.touches.length === 1 && previous
                ? Array.from(event.touches).find(
                    (entry) => entry.identifier === previous.identifier,
                  )
                : null
            if (!touch || !previous) return
            const movement = touch.clientY - previous.y
            if (Math.abs(movement) > SCROLL_TOLERANCE)
              historyTouch.current = {
                identifier: touch.identifier,
                y: touch.clientY,
              }
            if (
              movement > SCROLL_TOLERANCE &&
              viewport.scrollTop <= 160 &&
              bridge.hasMore &&
              !bridge.historyError &&
              !consumesUpwardScroll(event.target, viewport)
            )
              void loadOlder()
            if (
              viewport.scrollHeight - viewport.clientHeight <=
                SCROLL_TOLERANCE ||
              consumesUpwardScroll(event.target, viewport) ||
              consumesUpwardScroll(event.target, viewport, false)
            ) {
              event.stopPropagation()
              return
            }
            pauseFollowing()
          }}
          onTouchMove={capturePagingReading}
          onTouchEnd={() => {
            historyTouch.current = null
          }}
          onTouchCancel={() => {
            historyTouch.current = null
          }}
          onPointerMove={(event) => {
            if (event.buttons) {
              transcriptRef.current?.retainReadingDisclosures(event.target)
              transcriptRef.current?.cancelAnchor()
              capturePagingReading()
            }
          }}
          onFocusCapture={(event) => {
            if (event.target !== event.currentTarget)
              transcriptRef.current?.retainReadingDisclosures(event.target)
          }}
          onKeyDownCapture={(event) => {
            if (
              ![
                "Home",
                "End",
                "PageUp",
                "PageDown",
                "ArrowUp",
                "ArrowDown",
              ].includes(event.key)
            )
              return
            const target = event.target
            if (
              target instanceof HTMLElement &&
              (target.isContentEditable ||
                target.closest(
                  "input, textarea, select, [role='combobox'], [role='radio'], [role='checkbox'], [role='listbox'], [role='menu']",
                ))
            ) {
              return
            }
            if (
              consumesUpwardScroll(
                target,
                event.currentTarget,
                ["Home", "PageUp", "ArrowUp"].includes(event.key),
              )
            ) {
              transcriptRef.current?.retainReadingDisclosures(target)
              event.stopPropagation()
              return
            }
            const fits =
              event.currentTarget.scrollHeight -
                event.currentTarget.clientHeight <=
              SCROLL_TOLERANCE
            if (
              ["Home", "PageUp", "ArrowUp"].includes(event.key) &&
              event.currentTarget.scrollTop <= 160 &&
              bridge.hasMore &&
              !bridge.historyError
            ) {
              void loadOlder()
              if (fits) {
                event.preventDefault()
                event.stopPropagation()
                return
              }
            }
            if (fits) {
              event.stopPropagation()
              return
            }
            if (event.key === "Home") {
              event.preventDefault()
              event.stopPropagation()
              pauseFollowing(false)
              transcriptRef.current?.scrollToStart()
              rememberProgrammaticScroll()
            } else if (["PageUp", "ArrowUp"].includes(event.key))
              pauseFollowing()
            else if (event.key === "End") {
              event.preventDefault()
              event.stopPropagation()
              resumeFollowing()
            } else if (
              ["PageDown", "ArrowDown"].includes(event.key) &&
              followBottom.current
            ) {
              event.stopPropagation()
            }
            capturePagingReading()
          }}
          onScroll={() => {
            const history = historyRef.current
            if (!history) return
            const top = history.scrollTop
            const movedUp = top < lastScrollTop.current
            const movedDown = top > lastScrollTop.current
            const atBottom =
              history.scrollHeight - top - history.clientHeight <=
              SCROLL_TOLERANCE
            lastScrollTop.current = top
            if (!transcriptRef.current?.isRestoringAnchor()) {
              if (
                history.scrollHeight - history.clientHeight <=
                SCROLL_TOLERANCE
              )
                manuallyPaused.current = false
              else if (movedUp && !atBottom) {
                historyPreparation.current.stopped = true
                manuallyPaused.current = true
              } else if (atBottom && (!manuallyPaused.current || movedDown)) {
                if (manuallyPaused.current) {
                  transcriptRef.current?.releaseReadingDisclosures()
                  transcriptRef.current?.scrollToLatest()
                }
                manuallyPaused.current = false
              }
              followBottom.current = !manuallyPaused.current
            }
            measureHistoryPosition()
          }}
        >
          <div
            ref={contentRef}
            className="agent-history-content"
            role="presentation"
            aria-live="off"
          >
            <div ref={historyStartRef} className="agent-history-start">
              {historyNotice ? (
                <div className="agent-history-error w-full">
                  <AgentErrorNotice
                    operation="history"
                    source="platform"
                    technicalDetail={agentErrorText(bridge.historyError)}
                    className="w-full"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void loadOlder(true)}
                      disabled={bridge.loadingOlder}
                    >
                      {t("common.retry")}
                    </Button>
                  </AgentErrorNotice>
                </div>
              ) : (
                <>
                  {bridge.loadingOlder ? (
                    <p className="agent-loading" role="status">
                      <Loader2 aria-hidden="true" />
                      {t("agentBridge.history.loadingOlder")}
                    </p>
                  ) : bridge.hasMore && !bridge.historyError ? (
                    <p className="agent-history-end" aria-hidden="true">
                      {t("agentBridge.history.scrollUpForOlder")}
                    </p>
                  ) : loadedOlder ? (
                    <p className="agent-history-end" role="status">
                      {t("agentBridge.history.beginning")}
                    </p>
                  ) : null}
                  {bridge.hasMore && !bridge.historyError && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="sr-only focus:not-sr-only"
                      aria-disabled={bridge.loadingOlder}
                      onFocus={() => {
                        pauseFollowing(false)
                        setNearBottom(false)
                      }}
                      onClick={() => {
                        if (!bridge.loadingOlder) void loadOlder()
                      }}
                    >
                      {t("agentBridge.history.loadOlder")}
                    </Button>
                  )}
                </>
              )}
            </div>
            {showProjectContextPrompt &&
              historyReady &&
              !busy &&
              onUploadProjectContext &&
              onSkipProjectContext && (
                <aside className="agent-context-prompt">
                  <h3>{t("paper.source.projectContext.title")}</h3>
                  <p>{t("paper.source.projectContext.description")}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={onUploadProjectContext}
                    >
                      <Upload aria-hidden="true" />
                      {t("paper.source.projectContext.upload")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={onSkipProjectContext}
                    >
                      {t("paper.source.projectContext.skip")}
                    </Button>
                  </div>
                </aside>
              )}
            {showWelcome && (
              <div className="agent-welcome">
                <span className="agent-welcome-eyebrow">
                  {t(stage === "autodesign" ? "autodesign.agent" : "agentBridge.assistant")}
                </span>
                {guidance?.icon}
                <h2>{stageTitle}</h2>
                <p>{stageDescription}</p>
                <div className="agent-starters">
                  {stageExamples.map((example) => (
                    <button
                      type="button"
                      key={example}
                      onClick={() => {
                        updateDraft(example)
                        textareaRef.current?.focus()
                      }}
                    >
                      {guidance?.starter ?? example}
                      <ArrowUp aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {arxivIntake && showWelcome && (
              <form
                className="agent-arxiv"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (canSend && arxivQuery.trim())
                    void submit(
                      t("paper.source.arxivPrompt", {
                        query: arxivQuery.trim(),
                      }),
                    )
                }}
              >
                <label htmlFor={`${inputId}-arxiv`}>
                  <Search aria-hidden="true" />
                  {t("paper.source.arxivTitle")}
                </label>
                <p>{t("paper.source.arxivDescription")}</p>
                <Textarea
                  id={`${inputId}-arxiv`}
                  value={arxivQuery}
                  onChange={(event) => setArxivQuery(event.target.value)}
                  rows={2}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={!canSend || !arxivQuery.trim()}
                >
                  {t("agentBridge.searchArxiv")}
                </Button>
              </form>
            )}
            <AgentTranscript
              ref={transcriptRef}
              messages={transcriptMessages}
              viewportRef={historyRef}
              isFollowingBottom={isFollowingBottom}
              followingBottom={nearBottom}
              tailContent={
                <>
                  {editRecovery}
                  {(bridge.loading ||
                    (bridge.historyError && !showHistoryError)) &&
                    !transcriptMessages.length && <AgentHistoryLoading />}
                  {busy && !unconfirmedSend && (
                    <AgentRuntimeProgress
                      status={
                        stopping ||
                        submitting ||
                        unconfirmedSend ||
                        bridge.interactions.length
                          ? null
                          : bridge.runtimeStatus
                      }
                      cancelling={stopping}
                      fallback={t(
                        stopping
                          ? "agentBridge.stopping"
                          : unconfirmedSend
                            ? "agentBridge.sendFeedback.unconfirmed"
                            : submitting
                              ? "agentBridge.sending"
                              : bridge.interactions.length
                                ? "agentBridge.waiting"
                                : "agentBridge.working",
                      )}
                    />
                  )}
                </>
              }
              onProgrammaticScroll={rememberProgrammaticScroll}
              activeTurnId={activeTurnId ?? undefined}
              canEdit={!locked && modelReady && !editing && !pendingSend}
              onEdit={editMessage}
              onOpenArtifact={openArtifact}
              onReadingIntent={beginActivityReading}
              editingMessageId={
                inlineEditing ? editDraft.replaceMessageId : undefined
              }
              editingContent={inlineEditing ? editingContent : undefined}
              interactions={bridge.interactions}
              onAnswer={bridge.answer}
            />
          </div>
        </div>
        {canJumpToLatest && (
          <Button
            ref={jumpButtonRef}
            className="agent-jump"
            type="button"
            size="sm"
            variant="outline"
            onClick={(event) => {
              event.preventDefault()
              resumeFollowing(true)
            }}
          >
            <ArrowDown aria-hidden="true" />
            {t("agentBridge.history.jumpToLatest")}
          </Button>
        )}
      </div>
      <footer className="agent-footer">
        {notice && (
          <div className="agent-error">
            <AgentErrorNotice
              key={notice.operation}
              operation={notice.operation}
              source={
                notice.operation === "connection" ? "transport" : "platform"
              }
              technicalDetail={notice.message}
              explanation={
                unconfirmedSend
                  ? t("agentBridge.sendFeedback.unconfirmedExplanation")
                  : localErrorState?.origin !== "edit" &&
                      localErrorState?.code === "history_changed"
                    ? t("agentBridge.elements.historyChanged")
                    : undefined
              }
              className="flex-1"
            >
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={notice.operation === "session" && session.isFetching}
                onClick={() => {
                  if (notice.operation === "connection") {
                    bridge.retryConnection()
                    return
                  }
                  if (notice.operation === "session") {
                    void session.refetch()
                    return
                  }
                  setLocalError("")
                  if (unconfirmedSend && pendingSend) {
                    const owned = ownedTurns.current.get(pendingSend.turnId)
                    if (owned)
                      void submit(owned.text, {
                        turnId: pendingSend.turnId,
                        fromComposer: owned.fromComposer,
                      })
                  } else bridge.clearCommandError?.()
                }}
              >
                {t(
                  unconfirmedSend || notice.operation !== "command"
                    ? "common.retry"
                    : "common.close",
                )}
              </Button>
            </AgentErrorNotice>
          </div>
        )}
        {!modelReady && (
          <div className="agent-setup">
            <span>{t("agentBridge.configureHint")}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={onConfigureModel}
            >
              <Settings2 aria-hidden="true" />
              {t("paper.model.configure")}
            </Button>
          </div>
        )}
        {modelReady && !prerequisiteReady && !autoWorkflow && (
          <p className="agent-prerequisite">
            {t("paper.runtime.prerequisiteDescription")}
          </p>
        )}
        <form
          id={`${inputId}-form`}
          className="agent-composer"
          data-active={busy || undefined}
          onSubmit={(event) => {
            event.preventDefault()
            if (canSendDraft)
              void submit(draftRef.current.text, {
                fromComposer: true,
                layoutSourceVersionId: draftRef.current.layoutSourceVersionId,
              })
          }}
        >
          {discussion && (
            <div
              data-testid="rebuttal-discussion"
              className="mb-1 flex min-w-0 items-center gap-2 rounded-lg border bg-muted/35 py-1 pl-2.5 pr-1 text-xs"
            >
              <MessageSquareQuote
                className="size-4 shrink-0 text-primary"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p
                  className="truncate font-medium"
                  title={discussion.region.title}
                >
                  {t("paper.rebuttalPane.discuss")} · {discussion.region.title}
                </p>
                {discussion.current ? (
                  <p className="truncate text-muted-foreground">
                    {discussion.region.content.slice(0, 140)}
                  </p>
                ) : (
                  <p className="text-destructive" role="status">
                    {t("paper.rebuttalPane.updated")}
                  </p>
                )}
              </div>
              {onDiscussSelection && discussion.current && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="discuss-selection"
                  onClick={() => onDiscussSelection(discussion.region)}
                >
                  {t("paper.rebuttalTree.annotate")}
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("paper.rebuttalPane.remove")}
                onClick={() => {
                  onRemoveDiscussion?.(discussion.token)
                  textareaRef.current?.focus({ preventScroll: true })
                }}
              >
                <X />
              </Button>
            </div>
          )}
          {composerContext?.preview}
          {composerPanel}
          {composerInputError && (
            <p
              id={`${inputId}-command-error`}
              role="alert"
              className="px-1 text-sm text-destructive"
            >
              {composerInputError}
            </p>
          )}
        </form>
        <p className="agent-composer-hint">
          {t("agentBridge.composer.hint")}
          {!bridge.connected &&
            !bridge.loading &&
            !notice &&
            !historyNotice && (
              <span className="inline-flex items-baseline gap-1">
                {t("agentBridge.reconnecting")}
                {bridge.resumingStream && !bridge.historyError && (
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:text-foreground"
                    onClick={bridge.retryConnection}
                  >
                    {t("common.retry")}
                  </button>
                )}
              </span>
            )}
        </p>
      </footer>
    </section>
  )
}
