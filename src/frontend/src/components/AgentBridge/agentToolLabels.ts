import type { TFunction } from "i18next"

const builtinLabels = new Map([
  ["ListMcpResourcesTool", "listResources"],
  ["ReadMcpResourceTool", "readResource"],
  ["TodoWrite", "todoWrite"],
  ["CronList", "listSchedules"],
  ["CronCreate", "createSchedule"],
  ["CronDelete", "deleteSchedule"],
  ["Read", "read"],
  ["Skill", "skill"],
  ["Write", "write"],
  ["Edit", "edit"],
  ["MultiEdit", "edit"],
  ["Glob", "glob"],
  ["Grep", "grep"],
  ["Bash", "bash"],
  ["NotebookEdit", "notebook"],
  ["WebSearch", "webSearch"],
  ["WebFetch", "webFetch"],
  ["ToolSearch", "toolSearch"],
  ["AskUserQuestion", "ask"],
  ["ExitPlanMode", "plan"],
  ["Agent", "delegate"],
  ["Task", "delegate"],
])

const mcpLabels = new Map([
  ["mcp__llm4ad_stage__read_annotation_batch", "read_annotation_batch"],
  ["mcp__llm4ad_stage__propose_annotation_batch", "propose_annotation_batch"],
  ["mcp__llm4ad_stage__get_proposal_finalization", "get_proposal_finalization"],
  ["mcp__llm4ad_stage__render_final_document", "render_final_document"],
  ["mcp__llm4ad_stage__confirm_final_document", "confirm_final_document"],
  ["mcp__llm4ad_stage__check_typst", "check_typst"],
  ["mcp__llm4ad_stage__build_algorithm_task", "build_algorithm_task"],
  ["mcp__llm4ad_stage__get_region_context", "get_region_context"],
  ["mcp__llm4ad_stage__read_region_request", "read_region_request"],
  ["mcp__llm4ad_stage__propose_region_change", "propose_region_change"],
  ["mcp__llm4ad_stage__import_arxiv_paper", "import_arxiv_paper"],
  ["mcp__llm4ad_stage__read_predecessor_artifact", "read_predecessor_artifact"],
  ["mcp__llm4ad_stage__list_algorithm_proposals", "list_algorithm_proposals"],
  ["mcp__llm4ad_stage__link_algorithm_task", "link_algorithm_task"],
  ["mcp__llm4ad_stage__linked_task_status", "linked_task_status"],
  ["mcp__llm4ad_stage__create_child_task", "create_child_task"],
  ["mcp__llm4ad_stage__patch_child_parameters", "patch_child_parameters"],
  ["mcp__llm4ad_stage__start_linked_task", "start_linked_task"],
  ["mcp__llm4ad_stage__stop_linked_task", "stop_linked_task"],
  ["mcp__llm4ad_stage__get_workflow_context", "get_workflow_context"],
  ["mcp__llm4ad_stage__report_workflow_step", "report_workflow_step"],
  ["mcp__llm4ad_stage__record_reviewer_feedback", "record_reviewer_feedback"],
  ["mcp__llm4ad_stage__publish_research_revision", "publish_research_revision"],
  ["mcp__llm4ad_stage__publish_stage_result", "publish_stage_result"],
  [
    "mcp__llm4ad_autodesign__publish_design_artifact",
    "publish_design_artifact",
  ],
  ["mcp__llm4ad_autodesign__get_task_context", "get_task_context"],
  ["mcp__llm4ad_autodesign__get_memory_context", "get_memory_context"],
  ["mcp__llm4ad_autodesign__list_memory_cards", "list_memory_cards"],
  ["mcp__llm4ad_autodesign__save_memory_card", "save_memory_card"],
  ["mcp__llm4ad_autodesign__update_project_name", "update_project_name"],
  ["mcp__llm4ad_autodesign__list_task_files", "list_task_files"],
  ["mcp__llm4ad_autodesign__read_task_file", "read_task_file"],
  ["mcp__llm4ad_autodesign__get_experiment_summary", "get_experiment_summary"],
  ["mcp__llm4ad_autodesign__query_experiment", "query_experiment"],
  ["mcp__llm4ad_autodesign__run_analysis_script", "run_analysis_script"],
  ["mcp__llm4ad_autodesign__get_analysis_output", "get_analysis_output"],
  ["mcp__llm4ad_autodesign__compare_experiments", "compare_experiments"],
  ["mcp__llm4ad_autodesign__create_child_task", "create_child_task"],
  ["mcp__llm4ad_autodesign__patch_child_parameters", "patch_child_parameters"],
  ["mcp__llm4ad_autodesign__patch_task_parameters", "patch_task_parameters"],
  ["mcp__llm4ad_autodesign__sync_task_draft", "sync_task_draft"],
  ["mcp__llm4ad_autodesign__validate_project", "validate_project"],
  ["mcp__llm4ad_autodesign__prepare_task", "prepare_task"],
  ["mcp__llm4ad_autodesign__start_task", "start_task"],
  ["mcp__llm4ad_autodesign__stop_task", "stop_task"],
  ["mcp__research_search__search", "search"],
  ["mcp__research_search__read_webpage", "read_webpage"],
  ["mcp__arxiv__citation_graph", "citation_graph"],
  ["mcp__arxiv__download_paper", "download_paper"],
  ["mcp__arxiv__export_citations", "export_citations"],
  ["mcp__arxiv__get_abstract", "get_abstract"],
  ["mcp__arxiv__get_paper_latex", "get_paper_latex"],
  ["mcp__arxiv__get_paper_latex_section", "get_paper_latex_section"],
  ["mcp__arxiv__get_paper_outline", "get_paper_outline"],
  ["mcp__arxiv__list_paper_latex_sections", "list_paper_latex_sections"],
  ["mcp__arxiv__list_papers", "list_papers"],
  ["mcp__arxiv__read_paper", "read_paper"],
  ["mcp__arxiv__read_paper_section", "read_paper_section"],
  ["mcp__arxiv__search_paper_text", "search_paper_text"],
  ["mcp__arxiv__search_papers", "search_papers"],
])

/** Translate known display names without changing native tool identities. */
export function agentToolLabel(name: string | undefined, t: TFunction): string {
  if (!name) return t("agentBridge.tool")
  const mcpKey = mcpLabels.get(name)
  if (mcpKey) return t(`agentBridge.elements.mcpTools.${mcpKey}`)
  const key = builtinLabels.get(name)
  return key ? t(`agentBridge.runtimeProgress.tools.${key}`) : name
}

/** Classify only documented SDK task types; background work is not a subagent. */
export function agentTaskKind(type: string | undefined) {
  if (type === "local_agent" || type === "remote_agent") return "subagent"
  if (type === "local_bash") return "background"
  return "task"
}
