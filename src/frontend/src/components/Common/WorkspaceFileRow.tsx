import {
  ChevronDown,
  ChevronRight,
  FileCode,
  File as FileIcon,
  FileText,
  Folder,
  FolderOpen,
  ImageIcon,
  Loader2,
} from "lucide-react"
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

const INDENT_PER_DEPTH = 12

/** Preserves the start and extension of a long display name. */
function middleEllipsis(name: string, head = 18, tail = 10): string {
  if (name.length <= head + tail + 1) return name
  return `${name.slice(0, head)}…${name.slice(-tail)}`
}

/** Shows the file kind using the workspace explorer's icon palette. */
function FileKindIcon({ name }: { name: string }) {
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  const cls = "size-3.5 shrink-0"
  if (["png", "jpg", "jpeg", "gif", "svg", "webp", "pdf"].includes(ext))
    return (
      <ImageIcon className={cn(cls, "text-purple-500")} aria-hidden="true" />
    )
  if (["py", "js", "ts", "json", "yaml", "yml"].includes(ext))
    return <FileCode className={cn(cls, "text-cyan-500")} aria-hidden="true" />
  if (["md", "txt", "tex", "log"].includes(ext))
    return (
      <FileText
        className={cn(cls, "text-muted-foreground")}
        aria-hidden="true"
      />
    )
  return (
    <FileIcon className={cn(cls, "text-muted-foreground")} aria-hidden="true" />
  )
}

/** Renders a workspace entry; callers own expansion, opening, and row actions. */
export default function WorkspaceFileRow({
  name,
  path,
  depth,
  expanded,
  loading = false,
  onActivate,
  detail,
  actions,
  actionsOpen = false,
}: {
  name: string
  path: string
  depth: number
  /** Omit for files. */
  expanded?: boolean
  loading?: boolean
  onActivate: () => void
  detail?: ReactNode
  actions?: ReactNode
  actionsOpen?: boolean
}) {
  const isDirectory = expanded !== undefined
  const Chevron = loading ? Loader2 : expanded ? ChevronDown : ChevronRight
  const FolderIcon = expanded ? FolderOpen : Folder
  const displayName = middleEllipsis(name)

  return (
    <li>
      <div
        style={{ paddingLeft: `${depth * INDENT_PER_DEPTH + 4}px` }}
        className={cn(
          "group flex items-center gap-1 rounded py-1 pr-1 text-xs hover:bg-primary/6",
          actionsOpen && "bg-primary/6",
        )}
      >
        <button
          type="button"
          onClick={onActivate}
          data-file-path={path}
          title={path}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-ring"
        >
          {isDirectory ? (
            <>
              <Chevron
                className={cn(
                  "size-3 shrink-0 text-muted-foreground",
                  loading && "animate-spin",
                )}
                aria-hidden="true"
              />
              <FolderIcon
                className="size-3.5 shrink-0 text-amber-500"
                aria-hidden="true"
              />
            </>
          ) : (
            <>
              <span className="w-3 shrink-0" />
              <FileKindIcon name={name} />
            </>
          )}
          <span
            className="min-w-0 flex-1 truncate text-foreground/80"
            aria-hidden={displayName !== name || undefined}
          >
            {displayName}
          </span>
          {displayName !== name && <span className="sr-only">{name}</span>}
          {detail}
        </button>
        {actions}
      </div>
    </li>
  )
}
