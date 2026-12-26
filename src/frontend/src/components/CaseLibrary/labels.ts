import type { CaseKind, CaseStatus, VersionStatus } from "@/lib/caseLibrary"

/** Licenses offered by every case publishing form. */
export const CASE_LICENSES = [
  "MIT",
  "Apache-2.0",
  "BSD-3-Clause",
  "CC-BY-4.0",
] as const

export function text(zh: boolean, zhText: string, enText: string) {
  return zh ? zhText : enText
}

export function versionStatusText(status: VersionStatus, zh: boolean) {
  const labels: Record<VersionStatus, [string, string]> = {
    draft: ["草稿", "Draft"],
    in_review: ["待审核", "In review"],
    published: ["已发布", "Published"],
    rejected: ["已驳回", "Rejected"],
    withdrawn: ["已撤回", "Withdrawn"],
    delisted: ["已下架", "Delisted"],
  }
  return text(zh, labels[status][0], labels[status][1])
}

export function caseKindText(kind: CaseKind, zh: boolean) {
  return kind === "official" ? text(zh, "官方", "Official") : text(zh, "社区", "Community")
}

export function caseStatusText(status: CaseStatus, zh: boolean) {
  const labels: Record<CaseStatus, [string, string]> = {
    active: ["公开", "Listed"],
    unlisted: ["作者下架", "Unlisted"],
    suspended: ["管理员停用", "Suspended"],
  }
  return text(zh, labels[status][0], labels[status][1])
}

export function formatCaseDateTime(value: string | null | undefined) {
  if (!value) return "—"
  return new Date(value).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

const errorMessages: Record<string, [string, string]> = {
  self_review: ["社区版本需要由其他审核者批准", "Another reviewer must approve a community version"],
  invalid_state: ["该版本状态已变化，请刷新后重试", "This version changed state, refresh and retry"],
  version_frozen: ["该版本已提交或发布，无法继续修改", "This version is already submitted or published and can no longer be changed"],
  review_in_progress: ["该案例已有待审核版本", "This case already has a pending version"],
  archive_invalid: ["归档校验未通过，请重新发布", "Archive validation failed, publish again"],
  archive_building: ["归档仍在生成中", "The archive is still being built"],
  archive_missing: ["归档不存在", "The archive is missing"],
  asset_missing: ["归档不存在", "The archive is missing"],
  asset_corrupt: ["归档内容校验失败", "Archive integrity check failed"],
  title_required: ["请填写标题", "Title is required"],
  readme_required: ["请填写 README", "README is required"],
  license_required: ["请选择许可证", "A license is required"],
  rights_required: ["请确认分发授权", "Confirm distribution rights"],
  reason_required: ["请填写原因", "A reason is required"],
  forbidden: ["没有操作权限", "You do not have permission"],
  suspended: ["案例已被管理员停用", "This case is suspended by an administrator"],
  official_direct_publish_required: [
    "官方案例请通过官方发布入口直接发布",
    "Official cases must be published through the official publish action",
  ],
  no_current_version: ["当前没有可公开的已发布版本", "There is no current published version"],
  idempotency_conflict: ["重复的导入请求，请重新打开导入窗口", "Duplicate import request; reopen the import dialog"],
  invalid_structure: ["归档结构无效", "Invalid archive structure"],
  invalid_config: ["归档配置无效", "Invalid archive configuration"],
  invalid_source: ["归档来源无效", "Invalid archive source"],
  invalid_kind: ["案例类型不匹配", "Case kind mismatch"],
  invalid_action: ["无效操作", "Invalid action"],
  slug_collision: ["案例标识冲突，请重试", "Slug collision, please retry"],
  stale: ["归档内容已变化，请重试", "The archive changed, please retry"],
  project_deleted: ["原项目已删除，无法继续", "The project was deleted"],
  project_not_found: ["目标项目不存在，请重新选择", "Target project not found; choose another"],
  empty: ["归档为空", "The archive is empty"],
  too_large: ["归档超出大小限制", "The archive is too large"],
  corrupt: ["归档内容损坏", "The archive is corrupted"],
  cancelled: ["操作已取消", "The operation was cancelled"],
  case_not_found: ["案例不存在或不可见", "Case not found"],
  version_not_found: ["版本不存在或不可见", "Version not found"],
  not_imported: ["该项目不是从案例库导入的", "This project was not imported from a case"],
  build_failed: ["归档生成失败", "Archive build failed"],
  publish_failed: ["官方发布失败，请检查后重试", "Official publication failed; check and retry"],
  import_not_recorded: ["导入记录未写入，请重试", "The import was not recorded; please retry"],
  download_failed: ["下载失败", "Download failed"],
  unavailable: ["服务暂不可用", "The service is unavailable"],
}

export function caseErrorText(code: string, zh: boolean) {
  const entry = errorMessages[code]
  if (entry) return text(zh, entry[0], entry[1])
  return code || text(zh, "操作失败", "Request failed")
}
