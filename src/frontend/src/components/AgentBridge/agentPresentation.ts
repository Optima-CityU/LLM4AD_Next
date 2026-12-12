import type { AgentErrorDetail } from "@/client"
import type { AgentMessage } from "@/lib/agentBridge"

/** Preserve structured native content when no plain-text representation exists. */
export function agentContentText(content: unknown): string {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (Array.isArray(content)) return content.map(agentContentText).join("\n")
  if (typeof content === "object") {
    const block = content as Record<string, unknown>
    if (typeof block.text === "string") return block.text
    if (typeof block.thinking === "string") return block.thinking
  }
  return JSON.stringify(content, null, 2) ?? ""
}

function isBlankPlainTextBlock(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length === 0
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const block = value as Record<string, unknown>
  return (
    block.type === "text" &&
    typeof block.text === "string" &&
    block.text.trim().length === 0 &&
    Object.keys(block).every((key) => key === "type" || key === "text")
  )
}

function isBlankPlainTextContent(content: unknown): boolean {
  if (content == null) return true
  return Array.isArray(content)
    ? content.every(isBlankPlainTextBlock)
    : isBlankPlainTextBlock(content)
}

/** Exclude only known empty prose while retaining structured native evidence. */
export function isBlankAgentAssistantProse(message: AgentMessage): boolean {
  if (
    message.role !== "assistant" ||
    (message.kind != null && message.kind !== "text") ||
    message.interaction != null ||
    message.error_detail != null ||
    message.error != null ||
    message.is_error === true ||
    message.is_api_error_message === true ||
    message.tool_use_id != null ||
    message.tool_name != null ||
    message.task_id != null ||
    message.task_type != null ||
    message.input != null
  )
    return false
  for (const [key, value] of Object.entries(message))
    if (
      key !== "content" &&
      key !== "raw_content" &&
      value != null &&
      typeof value === "object"
    )
      return false
  return (
    isBlankPlainTextContent(message.content) &&
    (message.raw_content == null ||
      isBlankPlainTextContent(message.raw_content))
  )
}

/** Resolve source links without allowing navigation outside the workspace. */
export function workspaceArtifactPath(href: string | undefined): string | null {
  if (!href || href.startsWith("#")) return null
  let path: string
  try {
    path = decodeURIComponent(href.split(/[?#]/, 1)[0])
  } catch {
    return null
  }
  if (
    path.includes("\\") ||
    path.includes("%") ||
    Array.from(path).some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  )
    return null
  if (path.startsWith("/workspace/source/"))
    path = path.slice("/workspace/source/".length)
  else if (path.startsWith("/workspace/"))
    path = path.slice("/workspace/".length)
  if (/^(?:\/|[a-z][a-z\d+.-]*:)/i.test(path)) return null
  const parts = path.split("/").filter((part) => part !== ".")
  if (parts.some((part) => !part || part === "..")) return null
  return parts.join("/") || null
}

export type AgentMessageGroup = {
  id: string
  kind: "message" | "thinking" | "tool"
  messages: AgentMessage[]
}

/** Fold adjacent activity only within the same turn and subagent. */
export function groupAgentMessages(
  messages: AgentMessage[],
): AgentMessageGroup[] {
  const groups: AgentMessageGroup[] = []
  for (const message of messages) {
    if (isBlankAgentAssistantProse(message)) continue
    const kind =
      message.kind === "thinking"
        ? "thinking"
        : message.kind === "tool" ||
            message.kind === "tool_use" ||
            message.kind === "tool_result" ||
            message.role === "tool"
          ? "tool"
          : "message"
    const previous = groups[groups.length - 1]
    const last = previous?.messages[previous.messages.length - 1]
    if (
      kind !== "message" &&
      previous?.kind === kind &&
      last?.turn_id === message.turn_id &&
      last?.parent_tool_use_id === message.parent_tool_use_id &&
      (kind === "thinking" || last?.tool_name === message.tool_name)
    ) {
      previous.messages.push(message)
    } else {
      groups.push({ id: message.id, kind, messages: [message] })
    }
  }
  return groups
}

export function isUuid(value: string): boolean {
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
    value,
  )
}

export function agentErrorText(error: unknown): string {
  if (error && typeof error === "object" && "body" in error) {
    const body = error.body as { detail?: unknown }
    if (body?.detail != null)
      return sanitizeAgentErrorText(agentContentText(body.detail))
  }
  return sanitizeAgentErrorText(
    error instanceof Error ? error.message : agentContentText(error),
  )
}

const ERROR_CREDENTIAL_KEY =
  "(?:authorization|proxy[-_]authorization|(?:anthropic[-_]|openai[-_])?api[-_]?key|x[-_]api[-_]key|access[-_]token|refresh[-_]token|client[-_]secret|password|passwd|token|secret)"

/** Redact credential-shaped diagnostics without classifying or truncating text. */
export function sanitizeAgentErrorText(text: string): string {
  return text
    .replace(
      new RegExp(
        `(\\b${ERROR_CREDENTIAL_KEY}["']?\\s*[:=]\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*')`,
        "gi",
      ),
      (_match, prefix: string, value: string) =>
        `${prefix}${value[0]}[REDACTED]${value[0]}`,
    )
    .replace(
      new RegExp(
        `(\\b${ERROR_CREDENTIAL_KEY}["']?\\s*[:=]\\s*(?:(?:Bearer|Basic)\\s+)?)[^\\s"',;}&#]+`,
        "gi",
      ),
      "$1[REDACTED]",
    )
    .replace(
      /([?&](?:api[-_]?key|key|access[-_]token|refresh[-_]token|token|secret|password|auth|authorization)=)[^&#\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, "$1[REDACTED]@")
    .replace(/\bsk-[a-z\d_-]{8,}/gi, "[REDACTED]")
}

export const AGENT_ERROR_CODES = new Set<AgentErrorDetail["code"]>([
  "connection_reset",
  "connection_failed",
  "timeout",
  "rate_limit",
  "overloaded",
  "authentication_failed",
  "permission_denied",
  "billing_error",
  "invalid_request",
  "context_length_exceeded",
  "runtime_unavailable",
  "runtime_failed",
  "response_parse_failed",
  "tool_failed",
  "request_failed",
  "unknown",
])

/** Retain original diagnostics and recorded metadata, including unknown codes. */
export function agentErrorDiagnostics(
  detail: AgentErrorDetail | null | undefined,
  fallback: string,
) {
  const text = detail?.technical_detail || fallback
  if (!detail) return sanitizeAgentErrorText(text)
  const metadata = Object.entries(detail)
    .filter(
      ([key, value]) =>
        key !== "technical_detail" && value != null && value !== "",
    )
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")
  return sanitizeAgentErrorText([text, metadata].filter(Boolean).join("\n\n"))
}
