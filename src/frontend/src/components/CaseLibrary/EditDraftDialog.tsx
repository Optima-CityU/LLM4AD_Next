import { Loader2, RefreshCw } from "lucide-react"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import {
  type CaseVersionSummary,
  caseLibraryApi,
} from "@/lib/caseLibrary"
import { CaseTagInput } from "./CaseTagInput"
import { CASE_LICENSES, caseErrorText, text } from "./labels"

type Props = {
  version: CaseVersionSummary | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone?: () => void
}

export function EditDraftDialog({ version, open, onOpenChange, onDone }: Props) {
  const { i18n } = useTranslation()
  const zh = i18n.language.startsWith("zh")
  const [title, setTitle] = useState("")
  const [summary, setSummary] = useState("")
  const [readme, setReadme] = useState("")
  const [changelog, setChangelog] = useState("")
  const [license, setLicense] = useState("MIT")
  const [licenseText, setLicenseText] = useState("")
  const [tags, setTags] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [loadedId, setLoadedId] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [error, setError] = useState("")
  const versionId = version?.id
  const ready = !!versionId && loadedId === versionId
  const licenseOptions = Array.from(
    new Set<string>([license, ...CASE_LICENSES]),
  ).filter(Boolean)

  function handleOpenChange(value: boolean) {
    if (busy) return
    if (!value) setLoadedId(null)
    onOpenChange(value)
  }

  useEffect(() => {
    if (!open || !versionId) return
    let cancelled = false
    setLoadedId(null)
    setError("")
    caseLibraryApi
      .getVersion(versionId)
      .then((detail) => {
        if (cancelled) return
        setTitle(detail.title)
        setSummary(detail.summary)
        setReadme(detail.readme_markdown)
        setChangelog(detail.changelog ?? "")
        setLicense(detail.license_key || "MIT")
        setLicenseText(detail.license_text ?? "")
        setTags(detail.tags.map((tag) => tag.label))
        setLoadedId(versionId)
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(
            caseErrorText(
              reason instanceof Error ? reason.message : "unavailable",
              zh,
            ),
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [open, versionId, zh, reloadKey])

  async function save() {
    if (!version || busy || !ready) return
    setBusy(true)
    setError("")
    try {
      await caseLibraryApi.update(version.id, {
        title: title.trim(),
        summary: summary.trim(),
        readme_markdown: readme,
        changelog: changelog.trim() || null,
        license_key: license,
        license_text: licenseText.trim() || null,
        tags,
      })
      onDone?.()
      setLoadedId(null)
      onOpenChange(false)
    } catch (reason) {
      setError(
        caseErrorText(
          reason instanceof Error ? reason.message : "unavailable",
          zh,
        ),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!busy}
        className="flex max-h-[88vh] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <DialogHeader className="shrink-0 space-y-1.5 border-b px-6 py-4 pr-12">
          <DialogTitle>{text(zh, "编辑草稿", "Edit draft")}</DialogTitle>
          <DialogDescription>
            {text(
              zh,
              "只能修改尚未提交的草稿；提交后内容会被冻结。",
              "Only unsubmitted drafts are editable. Submission freezes this content.",
            )}
          </DialogDescription>
        </DialogHeader>

        <fieldset
          disabled={busy}
          className="m-0 min-h-0 min-w-0 flex-1 overflow-y-auto border-0 px-6 py-5"
        >
          {!ready ? (
            error ? (
              <div className="flex flex-col items-start gap-3 py-6">
                <p className="text-sm text-destructive">{error}</p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadKey((value) => value + 1)}
                >
                  <RefreshCw className="size-4" />
                  {text(zh, "重试", "Retry")}
                </Button>
              </div>
            ) : (
              <p className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                {text(zh, "正在加载草稿…", "Loading draft…")}
              </p>
            )
          ) : (
            <div className="grid gap-4">
              <div className="grid gap-2">
                <Label htmlFor="edit-case-title">
                  {text(zh, "标题", "Title")}
                  <span className="ml-0.5 text-destructive" aria-hidden="true">
                    *
                  </span>
                </Label>
                <Input
                  id="edit-case-title"
                  value={title}
                  maxLength={160}
                  aria-required="true"
                  onChange={(event) => setTitle(event.target.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="edit-case-summary">
                  {text(zh, "一句话摘要", "Short summary")}
                </Label>
                <Input
                  id="edit-case-summary"
                  value={summary}
                  maxLength={1000}
                  onChange={(event) => setSummary(event.target.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="edit-case-readme">
                  README Markdown
                  <span className="ml-0.5 text-destructive" aria-hidden="true">
                    *
                  </span>
                </Label>
                <Textarea
                  id="edit-case-readme"
                  className="min-h-40"
                  value={readme}
                  maxLength={200_000}
                  aria-required="true"
                  onChange={(event) => setReadme(event.target.value)}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="edit-case-changelog">
                  {text(zh, "更新说明", "Changelog")}
                </Label>
                <Textarea
                  id="edit-case-changelog"
                  value={changelog}
                  maxLength={20_000}
                  onChange={(event) => setChangelog(event.target.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="grid gap-2">
                  <Label htmlFor="edit-case-license">
                    {text(zh, "许可证", "License")}
                    <span
                      className="ml-0.5 text-destructive"
                      aria-hidden="true"
                    >
                      *
                    </span>
                  </Label>
                  <Select value={license} onValueChange={setLicense}>
                    <SelectTrigger
                      id="edit-case-license"
                      className="w-full"
                      aria-required="true"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {licenseOptions.map((value) => (
                        <SelectItem key={value} value={value}>
                          {value}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="edit-case-tags">
                    {text(zh, "标签", "Tags")}
                  </Label>
                  <CaseTagInput
                    id="edit-case-tags"
                    value={tags}
                    onChange={setTags}
                    zh={zh}
                    max={8}
                    placeholder={text(
                      zh,
                      "输入标签，回车或逗号添加",
                      "Type a tag, press Enter or comma",
                    )}
                  />
                </div>
              </div>
              <div className="grid gap-2">
                <Label htmlFor="edit-case-license-text">
                  {text(zh, "许可证补充说明", "License terms")}
                </Label>
                <Textarea
                  id="edit-case-license-text"
                  value={licenseText}
                  maxLength={50_000}
                  onChange={(event) => setLicenseText(event.target.value)}
                />
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
            </div>
          )}
        </fieldset>

        <DialogFooter className="shrink-0 border-t bg-background px-6 py-4">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => handleOpenChange(false)}
          >
            {text(zh, "取消", "Cancel")}
          </Button>
          <Button
            disabled={busy || !ready || !title.trim() || !readme.trim()}
            onClick={() => void save()}
          >
            {busy && <Loader2 className="size-4 animate-spin" />}
            {text(zh, "保存草稿", "Save draft")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
