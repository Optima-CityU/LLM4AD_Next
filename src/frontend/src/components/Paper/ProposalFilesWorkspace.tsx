import {
  Download,
  FilePlus,
  FileText,
  FolderOpen,
  FolderPlus,
  History,
  type LucideIcon,
  MoreHorizontal,
  Trash2,
  Upload,
} from "lucide-react"
import { type ReactNode, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import type {
  PaperSourceVersionResponse,
  PaperWorkspaceSummary,
} from "@/client"
import { ArtifactIconButton } from "@/components/AutoResearch/ArtifactTree"
import {
  ResearchRailDisclosure,
  ResearchRailProjectInfo,
} from "@/components/AutoResearch/ResearchRailSection"
import {
  EDITABLE_SUFFIXES,
  PAPER_DIRECTORY_MARKER,
} from "@/components/Common/SourceNavigator"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { usePaperServices } from "@/hooks/paperServices"
import {
  LEGACY_PROPOSAL_WRITING_LOG_PATH,
  PROPOSAL_WRITING_LOG_PATH,
} from "@/lib/proposalWritingLog"
import { formatDateTime } from "@/lib/utils"
import { downloadHistoryFile } from "./history/historyApi"
import ProposalFileTree from "./ProposalFileTree"
import { ProposalPaneFontControls } from "./ProposalPaneReadability"
import ProposalTemplateDraft, {
  type ProposalTemplateDraftProps,
} from "./ProposalTemplateDraft"
import ProposalWritingTimeline from "./ProposalWritingTimeline"

const EMPTY_MANIFEST: readonly string[] = []
const WRITING_LOG_PATHS = new Set([
  PROPOSAL_WRITING_LOG_PATH,
  LEGACY_PROPOSAL_WRITING_LOG_PATH,
])

type EntryAction = {
  label: string
  icon: LucideIcon
  run: () => void
  destructive?: boolean
}

/** Uses one action trigger for the root and every actionable tree row. */
function EntryMenu({ label, items }: { label: string; items: EntryAction[] }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const selected = useRef<(() => void) | null>(null)
  if (!items.length) return null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ArtifactIconButton ref={trigger} icon={MoreHorizontal} title={label} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          const action = selected.current
          if (!action) return
          selected.current = null
          event.preventDefault()
          // Record the stable trigger as the origin when an action opens a dialog.
          trigger.current?.focus()
          action()
        }}
      >
        {items.map(({ label, icon: Icon, destructive, run }) => (
          <DropdownMenuItem
            key={label}
            variant={destructive ? "destructive" : "default"}
            onSelect={() => {
              selected.current = run
            }}
          >
            <Icon aria-hidden="true" />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Saved proposal files and their workspace actions, shared by desktop and the mobile drawer. */
export default function ProposalFilesWorkspace({
  project,
  activeSource,
  nextAction,
  templateDraft,
  onOpenFile,
  onOpenHistory,
  onUploadSource,
  onCreateFile,
  onCreateFolder,
  onDelete,
  canDelete,
}: {
  project: Pick<
    PaperWorkspaceSummary,
    "title" | "description" | "created_time" | "analysis_model_name"
  >
  activeSource?: PaperSourceVersionResponse
  nextAction?: ReactNode
  templateDraft?: ProposalTemplateDraftProps
  onOpenFile: (path: string) => void
  onOpenHistory: () => void
  onUploadSource: () => void
  onCreateFile: (path: string) => Promise<void>
  onCreateFolder: (path: string) => Promise<void>
  onDelete: (path: string) => void
  canDelete: (path: string, isDirectory: boolean) => boolean
}) {
  const { t } = useTranslation()
  const { local } = usePaperServices()
  const manifest = activeSource?.manifest ?? EMPTY_MANIFEST
  const visibleManifest = useMemo(
    () => manifest.filter((path) => !WRITING_LOG_PATHS.has(path)),
    [manifest],
  )
  const filesTrigger = useRef<HTMLButtonElement>(null)
  const createOrigin = useRef<HTMLElement | null>(null)
  const filesLabel = t("paper.proposalWorkspace.fileBrowser")
  const [create, setCreate] = useState<{
    directory: string
    folder: boolean
  } | null>(null)
  const [newName, setNewName] = useState("")
  const [pending, setPending] = useState(false)
  const openCreate = (directory: string, folder: boolean) => {
    const origin = document.activeElement
    createOrigin.current = origin instanceof HTMLElement ? origin : null
    setNewName("")
    setCreate({ directory, folder })
  }
  const trimmed = newName.trim()
  const path = create?.directory ? `${create.directory}/${trimmed}` : trimmed
  const valid = Boolean(
    create &&
      trimmed &&
      trimmed !== "." &&
      trimmed !== ".." &&
      trimmed !== PAPER_DIRECTORY_MARKER &&
      !trimmed.includes("/") &&
      !trimmed.includes("\\") &&
      !manifest.some(
        (entry) => entry === path || entry.startsWith(`${path}/`),
      ) &&
      (create.folder ||
        (!WRITING_LOG_PATHS.has(path) &&
          EDITABLE_SUFFIXES.some((suffix) =>
            trimmed.toLowerCase().endsWith(suffix),
          ))),
  )
  const add = async () => {
    if (!create || !valid || pending) return
    setPending(true)
    try {
      await (create.folder ? onCreateFolder(path) : onCreateFile(path))
      setCreate(null)
    } catch {
      toast.error(t("paper.proposalWorkspace.createFailed"))
    } finally {
      setPending(false)
    }
  }
  const actions = (entry: string, isDirectory: boolean) => {
    if (!activeSource || local) return null

    const items: EntryAction[] = isDirectory
      ? [
          {
            label: t("autoResearch.arl.files.newFile"),
            icon: FilePlus,
            run: () => openCreate(entry, false),
          },
          {
            label: t("autoResearch.arl.files.newFolder"),
            icon: FolderPlus,
            run: () => openCreate(entry, true),
          },
        ]
      : [
          {
            label: t("paper.proposalWorkspace.openFile", {
              defaultValue: "Open file",
            }),
            icon: FileText,
            run: () => onOpenFile(entry),
          },
          {
            label: t("paper.proposalWorkspace.downloadFile"),
            icon: Download,
            run: () => {
              void downloadHistoryFile(
                activeSource.workspace_id,
                `source:${activeSource.id}`,
                `source/${entry}`,
              ).catch(() => toast.error(t("paper.history.downloadFailed")))
            },
          },
        ]
    if (!entry) {
      items.push({
        label: t("paper.source.upload"),
        icon: Upload,
        run: onUploadSource,
      })
    } else if (canDelete(entry, isDirectory)) {
      items.push({
        label: t("autoResearch.arl.files.actions.delete"),
        icon: Trash2,
        run: () => onDelete(entry),
        destructive: true,
      })
    }
    return (
      <EntryMenu
        label={t("paper.proposalWorkspace.moreActions", {
          path: entry || filesLabel,
        })}
        items={items}
      />
    )
  }

  return (
    <div
      data-testid="proposal-sidebar-scroll"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
    >
      <div className="shrink-0">
        <ResearchRailProjectInfo
          label={t("paper.proposalWorkspace.projectInfo")}
          subject={project.title}
          description={project.description}
          created={
            project.created_time
              ? {
                  dateTime: project.created_time,
                  label: t("autoResearch.state.createdAt"),
                  text: formatDateTime(project.created_time),
                }
              : undefined
          }
          actions={<ProposalPaneFontControls />}
          metadata={
            project.analysis_model_name && (
              <span
                title={t("paper.model.analysis")}
                className="min-w-0 truncate rounded bg-muted/55 px-1.5 py-0.5 text-[10px]"
              >
                {project.analysis_model_name}
              </span>
            )
          }
        />
      </div>
      {nextAction && <div className="shrink-0">{nextAction}</div>}
      <div className="shrink-0">
        <ProposalWritingTimeline
          sourceVersionId={activeSource?.id}
          sourceHash={activeSource?.content_hash}
          manifest={manifest}
        />
        <ResearchRailDisclosure
          title={filesLabel}
          icon={FolderOpen}
          defaultOpen={false}
          keepMounted
          showActionsWhenClosed
          triggerRef={filesTrigger}
          bodyTestId="proposal-file-tree"
          bodyClassName="max-h-none overflow-visible"
          right={
            <>
              <ArtifactIconButton
                data-proposal-history=""
                icon={History}
                title={t("paper.history.title")}
                onClick={(event) => {
                  event.currentTarget.focus()
                  onOpenHistory()
                }}
              />
              {actions("", true)}
            </>
          }
        >
          <ProposalFileTree
            manifest={visibleManifest}
            onOpenFile={onOpenFile}
            actions={actions}
          />
        </ResearchRailDisclosure>
        {templateDraft && <ProposalTemplateDraft {...templateDraft} />}
      </div>
      <Dialog
        open={Boolean(create)}
        onOpenChange={(open) => {
          if (!open && !pending) setCreate(null)
        }}
      >
        <DialogContent
          className="sm:max-w-sm"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const origin = createOrigin.current
            const target = origin?.isConnected ? origin : filesTrigger.current
            target?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t(
                create?.folder
                  ? "autoResearch.arl.files.newFolder"
                  : "autoResearch.arl.files.newFile",
              )}
            </DialogTitle>
            <DialogDescription>
              {create?.directory || t("paper.proposalWorkspace.files")}
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void add()
            }}
            className="space-y-3"
          >
            <Input
              aria-label={t("paper.source.name")}
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              disabled={pending}
            />
            <DialogFooter>
              <Button type="submit" size="sm" disabled={pending || !valid}>
                {t("common.create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  )
}
