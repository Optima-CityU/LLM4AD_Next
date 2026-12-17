import { expect, test } from "bun:test"
import {
  canRestoreAgentDraft,
  type OwnedAgentTurn,
  readOwnedAgentTurns,
  writeOwnedAgentTurns,
} from "../src/components/AgentBridge/agentDraft"
import {
  agentContentText,
  groupAgentMessages,
  workspaceArtifactPath,
} from "../src/components/AgentBridge/agentPresentation"
import { CLAUDE_RUNTIME_PROVIDER_TYPES } from "../src/lib/researchModels"
import { parseResearchWorkspaceMode } from "../src/lib/researchWorkspace"

const sidebarSource = await Bun.file(
  new URL("../src/components/Sidebar/AppSidebar.tsx", import.meta.url),
).text()
const layoutSource = await Bun.file(
  new URL("../src/routes/_layout.tsx", import.meta.url),
).text()
const paperRouteSource = await Bun.file(
  new URL("../src/routes/_layout/papers.tsx", import.meta.url),
).text()
const sourceNavigatorSource = await Bun.file(
  new URL("../src/components/Common/SourceNavigator.tsx", import.meta.url),
).text()
const paperLayoutSource = await Bun.file(
  new URL("../src/routes/_layout_paper.tsx", import.meta.url),
).text()
const autoResearchLayoutSource = await Bun.file(
  new URL("../src/routes/_layout_autoresearch.tsx", import.meta.url),
).text()
const nativeRuntimeSource = await Bun.file(
  new URL("../src/components/Paper/PaperNativeRuntime.tsx", import.meta.url),
).text()

const transcriptSource = await Bun.file(
  new URL("../src/components/AgentBridge/AgentTranscript.tsx", import.meta.url),
).text()
const elementsSource = await Bun.file(
  new URL("../src/components/AgentBridge/AgentElements.tsx", import.meta.url),
).text()
const modelControlsSource = await Bun.file(
  new URL(
    "../src/components/AgentBridge/AgentModelControls.tsx",
    import.meta.url,
  ),
).text()

test("pending turn ownership round trips in scoped session storage and clears on settlement", () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  )
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  })
  try {
    const id = "11111111-2222-4333-8444-555555555555"
    const owned: OwnedAgentTurn = {
      text: "  Original untrimmed request\n",
      draftStamp: "sent",
      clearedStamp: "cleared",
      withdrawn: false,
      restored: false,
      fromComposer: true,
    }
    writeOwnedAgentTurns("workspace-a:session-a", new Map([[id, owned]]))
    expect(readOwnedAgentTurns("workspace-a:session-a").get(id)).toEqual(owned)
    expect(readOwnedAgentTurns("workspace-b:session-a").size).toBe(0)
    expect(readOwnedAgentTurns("workspace-a:session-b").size).toBe(0)
    writeOwnedAgentTurns("workspace-a:session-a", new Map())
    expect(values.has("workspace-a:session-a")).toBe(false)
    values.set(
      "bad-records",
      JSON.stringify([
        [id, { ...owned, clearedStamp: 1 }],
        ["invalid-id", owned],
      ]),
    )
    expect(readOwnedAgentTurns("bad-records").size).toBe(0)
    values.set("bad-json", "{")
    expect(readOwnedAgentTurns("bad-json").size).toBe(0)
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, "sessionStorage", descriptor)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
})

test("blocked session storage cannot prevent safe in-memory draft handling", () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  )
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get: () => {
      throw new Error("Storage blocked")
    },
  })
  try {
    expect(readOwnedAgentTurns("scope").size).toBe(0)
    expect(() => writeOwnedAgentTurns("scope", new Map())).not.toThrow()
    const owned: OwnedAgentTurn = {
      text: "Own request",
      draftStamp: "sent",
      withdrawn: false,
      restored: false,
      fromComposer: true,
    }
    expect(() =>
      writeOwnedAgentTurns(
        "scope",
        new Map([["11111111-2222-4333-8444-555555555555", owned]]),
      ),
    ).not.toThrow()
  } finally {
    if (descriptor)
      Object.defineProperty(globalThis, "sessionStorage", descriptor)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
})

test("workspace source links reject traversal, encoded traversal, and external paths", () => {
  expect(workspaceArtifactPath("./methods.md#result")).toBe("methods.md")
  expect(workspaceArtifactPath("/workspace/source/chapters/methods.typ")).toBe(
    "chapters/methods.typ",
  )
  for (const value of [
    "../private",
    "%2e%2e/private",
    "%252e%252e/private",
    "javascript:alert(1)",
    "//outside/file",
    "/etc/passwd",
    "folder\\private",
  ])
    expect(workspaceArtifactPath(value)).toBeNull()
})

test("activity folding preserves complete content and separate turn and subagent boundaries", () => {
  const content = "Full native tool output\n".repeat(1000)
  const groups = groupAgentMessages([
    {
      id: "a",
      role: "assistant",
      kind: "thinking",
      content: "Reasoning a",
      turn_id: "one",
    },
    {
      id: "b",
      role: "assistant",
      kind: "thinking",
      content: "Reasoning b",
      turn_id: "one",
    },
    {
      id: "c",
      role: "assistant",
      kind: "thinking",
      content: "Reasoning c",
      turn_id: "two",
    },
    {
      id: "d",
      role: "assistant",
      kind: "tool",
      tool_name: "Read",
      content,
      turn_id: "two",
    },
    {
      id: "e",
      role: "assistant",
      kind: "tool",
      tool_name: "Read",
      content,
      turn_id: "two",
      parent_tool_use_id: "child",
    },
  ])
  expect(groups.map((group) => group.messages.length)).toEqual([2, 1, 1, 1])
  expect(agentContentText(groups[2].messages[0].content)).toBe(content)
  expect(agentContentText([{ text: "Text" }, { thinking: "Reasoning" }])).toBe(
    "Text\nReasoning",
  )
})

test("late withdrawal cannot restore into an intentionally cleared or edited draft", () => {
  expect(
    canRestoreAgentDraft(
      "accepted",
      { text: "", stamp: "accepted" },
      { text: "", stamp: "accepted" },
    ),
  ).toBe(true)
  expect(
    canRestoreAgentDraft(
      "accepted",
      { text: "", stamp: "typed-then-cleared" },
      { text: "", stamp: "typed-then-cleared" },
    ),
  ).toBe(false)
  expect(
    canRestoreAgentDraft(
      "accepted",
      { text: "", stamp: "accepted" },
      { text: "Other tab draft", stamp: "other-tab" },
    ),
  ).toBe(false)
  expect(
    canRestoreAgentDraft(
      "accepted",
      { text: "", stamp: "accepted", replaceMessageId: "editing" },
      { text: "", stamp: "accepted" },
    ),
  ).toBe(false)
})

test("AutoDesign can begin with arXiv intake before a source upload", () => {
  expect(paperRouteSource).toContain("algorithmIntakeOpen")
  expect(paperRouteSource).toContain('stage="discovery_baseline"')
  expect(nativeRuntimeSource).toContain('t("paper.source.arxivPrompt"')
  expect(runtimeApiSource).toContain('"/runtime/arxiv-import"')
  expect(en.paper.source.arxivPrompt).toContain("arXiv")
  expect(zh.paper.source.arxivPrompt).toContain("arXiv")
})
const paperHooksSource = await Bun.file(
  new URL("../src/hooks/usePapers.ts", import.meta.url),
).text()
const readRebuttal = (name: string) =>
  Bun.file(
    new URL(`../src/components/Paper/Rebuttal${name}`, import.meta.url),
  ).text()
const [rebuttalPanelSource, branches, editors, summary, rebuttalStyles] =
  await Promise.all(
    [
      "Workbench.tsx",
      "Branches.tsx",
      "Editing.tsx",
      "Summary.tsx",
      "Workbench.css",
    ].map(readRebuttal),
  )
const [studio, graph, markdown] = await Promise.all(
  ["Studio.tsx", "FlowCanvas.tsx", "Markdown.tsx"].map(readRebuttal),
)
const flowSource = await Bun.file(
  new URL("../src/lib/rebuttalFlow.ts", import.meta.url),
).text()
const projection = await Bun.file(
  new URL("../src/lib/rebuttalTree.ts", import.meta.url),
).text()
const proposalFilesSource = await Bun.file(
  new URL(
    "../src/components/Paper/ProposalFilesWorkspace.tsx",
    import.meta.url,
  ),
).text()
const proposalFrameSource = await Bun.file(
  new URL(
    "../src/components/Paper/ProposalWorkspaceFrame.tsx",
    import.meta.url,
  ),
).text()
const autoResearchRouteSource = await Bun.file(
  new URL(
    "../src/routes/_layout_autoresearch/autoresearch.tsx",
    import.meta.url,
  ),
).text()
const textareaSource = await Bun.file(
  new URL("../src/components/ui/textarea.tsx", import.meta.url),
).text()
const discoveryPanelSource = await Bun.file(
  new URL(
    "../src/components/Paper/AlgorithmDiscoveryPanel.tsx",
    import.meta.url,
  ),
).text()
const generatedSdkSource = await Bun.file(
  new URL("../src/client/sdk.gen.ts", import.meta.url),
).text()
const generatedTypesSource = await Bun.file(
  new URL("../src/client/types.gen.ts", import.meta.url),
).text()
const runtimeApiSource = await Bun.file(
  new URL("../../backend/app/api/llm4ad/paper_runtime.py", import.meta.url),
).text()
const workflowSource = await Bun.file(
  new URL("../../backend/app/services/paper_workflow.py", import.meta.url),
).text()
const taskDockerfileSource = await Bun.file(
  new URL("../../backend/Dockerfile.task", import.meta.url),
).text()
const nginxApiProxySource = await Bun.file(
  new URL("../nginx-api-proxy.conf", import.meta.url),
).text()
const stagePublicationSkill = await Bun.file(
  new URL(
    "../../../skills/research-stage-publication/SKILL.md",
    import.meta.url,
  ),
).text()
const zh = await Bun.file(
  new URL("../src/i18n/locales/zh.json", import.meta.url),
).json()
const en = await Bun.file(
  new URL("../src/i18n/locales/en.json", import.meta.url),
).json()

test("research projects remain independent from normal project management", () => {
  expect(sidebarSource).toContain("function ResearchWorkspaceNav")
  expect(sidebarSource).toContain('path: "/papers"')
  expect(paperRouteSource).not.toContain("workspace.project_id")
  expect(layoutSource).toContain("<AppSidebar />")
  expect(paperLayoutSource).not.toContain("AppSidebar")
  expect(paperLayoutSource).toContain("h-screen")
})

test("autoresearch back navigation returns to the project list", () => {
  expect(autoResearchLayoutSource).toContain('to="/projects"')
  expect(autoResearchLayoutSource).toContain(
    'title={t("autoResearch.header.backToProjects")}',
  )
})

test("autorebuttal and AutoDesign are always available", () => {
  expect(parseResearchWorkspaceMode("manuscript")).toBe("manuscript")
  expect(parseResearchWorkspaceMode("algorithm")).toBe("algorithm")
  expect(sidebarSource).toContain('mode: "manuscript"')
  expect(sidebarSource).not.toContain('path: "/autodesign"')
  expect(sidebarSource).not.toContain("AUTO_REBUTTAL_ENABLED")
  expect(sidebarSource).not.toContain("AUTO_DISCOVERY_ENABLED")
  expect(paperRouteSource).not.toContain("AUTO_REBUTTAL_ENABLED")
  expect(paperRouteSource).not.toContain("AUTO_DISCOVERY_ENABLED")
})

test("autorebuttal presents shared answers once and isolates the full text in assembly", () => {
  expect(paperRouteSource).toContain("<RebuttalWorkbench")
  expect(paperRouteSource).not.toContain("<RebuttalEntriesPanel")
  expect(rebuttalPanelSource).toContain("<RebuttalStudio")
  expect(studio).toContain('view === "summary"')
  expect(flowSource.match(/itemForReply\(tree.shared,/g)).toHaveLength(1)
  expect(studio).toContain("<ReplyText reply={item.reply}")
  expect(branches).toContain('reading.jump("shared")')
  expect(branches).toContain("source_refs")
  expect(branches).not.toContain("tree.submission")
  expect(summary).toContain("content={tree.submission}")
  expect(projection).toContain("entry.concern_ids")
  expect(projection).toContain("output?.global_response")
  expect(projection).toContain("output?.open_placeholders")
  expect(projection).toContain("output?.findings")
  expect(projection).not.toContain("total_limit")
  expect(projection).not.toContain("reviewer_counts")
  expect(summary).not.toContain("URL.createObjectURL")
})

test("rebuttal guidance keeps author questions and findings in separate readable sections", () => {
  expect(summary).toContain("items={tree.authorIssues}")
  expect(summary).toContain("items={tree.findings}")
  expect(summary).toContain('className="rb-guidance"')
  expect(rebuttalStyles).toContain(".rb-guidance")
  expect(summary).not.toContain("grid-cols-2")
  expect(rebuttalPanelSource).not.toContain("max-w-3xl")
  expect(studio).toContain("<ProposalPaneFontControls")
})

test("an incremental report analysis remains readable without any prerequisite tab", () => {
  expect(studio).toContain("<RebuttalFlowCanvas")
  expect(studio).toContain("branches={work.branches}")
  expect(flowSource).toContain('r.stale ? "stale"')
  expect(studio).not.toContain("data-rebuttal-step")
  expect(projection).toContain("workspace.rebuttal_context")
  expect(projection).toContain("analysis.concerns")
  expect(projection).toContain("analysis.reviewer_cards")
  expect(branches).toContain("question.move")
  expect(branches).toContain("question.evidence")
  expect(branches).toContain("report.pending")
  expect(branches).toContain("report.replies")
  expect(branches).toContain("<RebuttalArchive")
  expect(paperRouteSource).not.toContain("REBUTTAL_STAGE_PREREQUISITES")
  expect(rebuttalPanelSource).not.toContain("viewForStage")
})

test("the optional AC message is separately reviewable and copy-ready", () => {
  expect(workflowSource).toContain(
    '"ac_summary": ("autorebuttal-workflow", _REVISION_PUBLICATION_SKILL)',
  )
  expect(projection).toContain("workspace.chair_message")
  expect(summary).toContain('id="chair"')
  expect(summary).toContain("content={tree.chairText}")
  expect(summary).toContain("ac_summary?.status")
  expect(summary).toContain("<RebuttalCopy content={content}")
  expect(zh.paper.workflow.stage.ac_summary).toBeTruthy()
  expect(en.paper.workflow.stage.ac_summary).toBeTruthy()
})

test("rebuttal copy and reference actions stay within their response card", () => {
  expect(branches).toContain("<RebuttalCopy content={reply.response}")
  expect(branches).toContain('data-rebuttal-action="discuss"')
  expect(branches).toContain('data-rebuttal-action="annotate"')
  expect(editors).toContain("useCopyToClipboard")
})

test("the persistent graph has accessible branch folds, current selection and wrapping", () => {
  expect(graph).toContain("aria-expanded={!card.folded}")
  expect(graph).toContain("aria-label={foldLabel}")
  expect(graph).toContain("aria-current={data.active || undefined}")
  expect(branches).toContain("data-rebuttal-report={report.id}")
  expect(branches).toContain("data-rebuttal-reply={reply.id || reply.key}")
  expect(branches).toContain("<RebuttalMarkdown")
  expect(markdown).toContain("<Markdown")
  expect(markdown).toContain("remarkPlugins={[remarkGfm, remarkMath]}")
  expect(rebuttalStyles).toContain("overflow-wrap: anywhere")
  expect(rebuttalStyles).toMatch(/\.rb-prose table\s*\{[^}]*overflow: auto/)
  expect(graph).toContain("llm4ad:rebuttal:folds:")
  expect(graph).toContain("view.positions")
})

test("the top workflow navigator hosts the native platform conversation", () => {
  expect(paperRouteSource).toContain("<PaperWorkflowStepper")
  expect(paperRouteSource).toContain("<PaperNativeRuntime")
  expect(nativeRuntimeSource).toContain("useAgentBridge")
  expect(nativeRuntimeSource).toContain("<AgentTranscript")
  expect(nativeRuntimeSource).toContain("<AgentModelControls")
  expect(nativeRuntimeSource).not.toContain("<iframe")
  expect(nativeRuntimeSource).not.toContain("postMessage")
  expect(nativeRuntimeSource).not.toContain("WebSocket")
  expect(nativeRuntimeSource).not.toContain("useEmbeddedAuthSession")
  expect(nativeRuntimeSource).not.toContain("embeddedAppearance")
})

test("proposal keeps the native conversation and uses the shared research rail", () => {
  expect(paperRouteSource).toContain("<ProposalWorkspaceFrame")
  expect(paperRouteSource).toContain("<ProposalFilesWorkspace")
  expect(paperRouteSource).toContain("<ProposalFileDialog")
  expect(paperRouteSource).not.toContain("<ProposalResultsDock")
  expect(proposalFrameSource).toContain("<ResearchRightRail")
  expect(autoResearchRouteSource).toContain("<ResearchRightRail")
  expect(proposalFilesSource).toContain("<ResearchRailDisclosure")
  expect(proposalFilesSource).toContain("<ProposalWritingTimeline")
})

test("proposal onboarding uses conversation and carries saved project briefs into the runtime", () => {
  expect(paperRouteSource).toMatch(
    /workspace\.mode === "proposal"\s*\? workspace\.description/,
  )
  expect(runtimeApiSource).toContain("Author-supplied proposal brief")
  expect(runtimeApiSource).toContain("project_context/")
  expect(paperRouteSource).toContain("purpose: uploadPurpose")
  expect(paperRouteSource).toMatch(
    /const autoWorkflow =\s*workspace\?\.mode === "proposal" \|\| workspace\?\.mode === "manuscript"/,
  )
  expect(paperRouteSource).toContain("conversationFirst={autoWorkflow}")
  expect(nativeRuntimeSource).toContain("paper.source.projectContext.title")
  expect(paperRouteSource).toContain("onUploadReferences={() => {")
  expect(paperRouteSource).toContain("openProjectContextUpload()")
  expect(paperRouteSource).toMatch(
    /composerAction=\{\s*proposalMode[\s\S]*?agent-reference-upload[\s\S]*?paper\.proposalWorkspace\.uploadReferences[\s\S]*?openProjectContextUpload\(\)/,
  )
  expect(proposalFilesSource).not.toContain(
    "paper.proposalWorkspace.uploadReferences",
  )
})

test("stage blockers stay compact and use stage-specific guidance", () => {
  expect(nativeRuntimeSource).toContain("<PopoverContent")
  expect(nativeRuntimeSource).toContain("paper.runtime.revisionDetails")
  expect(nativeRuntimeSource).toContain(
    "paper.runtime.rebuttalBaselineRevisionRequired",
  )
  expect(nativeRuntimeSource).toContain('stage !== "autorebuttal"')
  expect(nativeRuntimeSource).not.toContain(
    "paper.runtime.autorebuttalRevisionRequired",
  )
  expect(nativeRuntimeSource).not.toContain('className="flex max-h-40 shrink-0')
  expect(zh.paper.runtime.revisionRequired).not.toContain("终审")
})

test("editing a prior turn invalidates its stage or the automatic workflow", () => {
  expect(nativeRuntimeSource).toContain(
    "replaceMessageId: options.replaceMessageId",
  )
  expect(nativeRuntimeSource).toContain(
    "if (onConversationRewind) onConversationRewind()",
  )
  expect(nativeRuntimeSource).toContain("useInvalidatePaperWorkflowStage")
  expect(nativeRuntimeSource).toMatch(
    /expected_iteration:\s*autoWorkflow\s*\? undefined\s*: stageState\?\.iteration/,
  )
})

test("native research editing delegates context changes to the revision-guarded bridge", () => {
  expect(nativeRuntimeSource).not.toContain("forkSession")
  expect(transcriptSource).not.toContain("forkSession")
  expect(elementsSource).toContain("onEdit(message)")
  expect(nativeRuntimeSource).toContain("expectedHistoryRevision")
})

test("native tool activity stays read only and source links stay in the workspace", () => {
  expect(transcriptSource).toContain("<AgentElementView")
  expect(transcriptSource).not.toContain("navigate(")
  expect(transcriptSource).not.toContain("window.location")
  expect(elementsSource).toContain("workspaceArtifactPath(href)")
  expect(elementsSource).not.toContain("navigate(")
  expect(elementsSource).not.toContain("window.location")
})

test("autodiscovery separates research decisions from the final runnable task", () => {
  expect(workflowSource).toContain(
    '"discovery_baseline", "discovery_candidates", "discovery_evaluation", "discovery"',
  )
  expect(workflowSource).toContain('"algorithm-discovery"')
  expect(workflowSource).toContain('"llm4ad-task-builder"')
  expect(workflowSource).toContain('"discovery-baseline"')
  expect(workflowSource).toContain('"discovery-candidates"')
  expect(workflowSource).toContain('"discovery-evaluation"')
  expect(taskDockerfileSource).toContain(
    "skills/autodiscovery/algorithm-discovery",
  )
  expect(taskDockerfileSource).toContain(
    "skills/autodiscovery/discovery-baseline",
  )
  expect(taskDockerfileSource).toContain(
    "skills/autodiscovery/discovery-candidates",
  )
  expect(taskDockerfileSource).toContain(
    "skills/autodiscovery/discovery-evaluation",
  )
  expect(paperRouteSource).toContain("<PaperWorkflowStepper")
  expect(paperRouteSource).toContain("<AlgorithmStagePanel")
  expect(discoveryPanelSource).toContain("useCreatePaperProposalTasks")
  expect(discoveryPanelSource).toContain("proposal_ids: [proposal.id]")
  expect(discoveryPanelSource).toContain(
    'validation_report?.status === "passed"',
  )
  expect(discoveryPanelSource).toContain("proposal.package_manifest")
  expect(runtimeApiSource).toContain("mcp__llm4ad_stage__build_algorithm_task")
  expect(runtimeApiSource).toContain('request.workflow_stage == "discovery"')
  expect(runtimeApiSource).toContain(
    "mcp__llm4ad_stage__list_algorithm_proposals",
  )
  expect(discoveryPanelSource).toContain('to: "/evolution"')
  expect(zh.paper.workflow.stage.discoveryExamples).toHaveLength(3)
  expect(en.paper.workflow.stage.discoveryExamples).toHaveLength(3)
})

test("all paper workflows show model settings below the setup guidance", () => {
  expect(nativeRuntimeSource).toContain("<AgentModelControls")
  expect(nativeRuntimeSource).toContain("!modelReady &&")
  expect(nativeRuntimeSource).toContain("onClick={onConfigureModel}")
  expect(nativeRuntimeSource).toContain('t("paper.model.configure")')
  expect(paperRouteSource).toContain("modelReady={modelReady}")
  expect(paperRouteSource).toContain("onConfigureModel={openModelSettings}")
})

test("proposal and rebuttal share one conversation settings editor independently from deliverables", () => {
  expect(nativeRuntimeSource).toContain("onConfigurePreferences")
  expect(modelControlsSource).toContain("<AgentSettingsEditor")
  expect(modelControlsSource).toContain('t("agentBridge.settings.title")')
  expect(modelControlsSource).not.toContain('t("paper.preferences.configure")')
  expect(paperRouteSource).toContain("conversationPreferences={")
  expect(paperRouteSource).toContain(
    "JSON.stringify(workspace.conversation_preferences ?? {})",
  )
  expect(paperRouteSource).toContain("<AgentSettingsDialog")
  expect(generatedTypesSource).toContain(
    "export type PaperConversationPreferences",
  )
  expect(zh.paper.preferences.languageChinese).toBeTruthy()
  expect(en.paper.preferences.languageEnglish).toBeTruthy()
})

test("every proposal stage offers concrete conversation starters", () => {
  const stages = [
    "formatting",
    "literature",
    "rationale",
    "objectives",
    "methods",
    "innovation_plan",
    "foundation_feasibility",
    "final_review",
  ] as const

  for (const stage of stages) {
    const examples = zh.paper.workflow.stage[`${stage}Examples`]
    expect(examples).toHaveLength(3)
    expect(examples.every((example: string) => example.length > 20)).toBeTrue()
  }
  expect(nativeRuntimeSource).toContain("stageExamples")
  expect(nativeRuntimeSource).toContain("updateDraft(example)")
})

test("Anthropic and OpenAI providers can be bound through the protocol adapter", () => {
  expect(paperRouteSource).toContain("CLAUDE_RUNTIME_PROVIDER_TYPES")
  expect(CLAUDE_RUNTIME_PROVIDER_TYPES.has("anthropic")).toBe(true)
  expect(CLAUDE_RUNTIME_PROVIDER_TYPES.has("openai")).toBe(true)
  expect(CLAUDE_RUNTIME_PROVIDER_TYPES.has("openai_compatible")).toBe(true)
  expect(zh.paper.model.noProvidersHint).toContain("OpenAI")
  expect(en.paper.model.noProvidersHint).toContain("OpenAI")
})

test("the generated client exposes native agent HTTP commands", () => {
  expect(generatedSdkSource).toContain("createRuntimeSession")
  expect(generatedSdkSource).toContain("/agent/session")
  expect(generatedSdkSource).toContain("/agent/turns")
  expect(generatedSdkSource).toContain("/agent/cancel")
  expect(generatedSdkSource).toContain("/agent/interactions/")
  expect(paperHooksSource).toContain("usePaperRuntimeSession")
  expect(paperHooksSource).not.toContain("usePaperAgentRun")
})

test("stage profiles use official Skills, MCP tools, and native questions", () => {
  expect(runtimeApiSource).toContain('"AskUserQuestion"')
  expect(runtimeApiSource).toContain('"Skill"')
  expect(runtimeApiSource).toContain('"mcpServers": mcp_servers')
  expect(runtimeApiSource).toContain("mcp__llm4ad_stage__publish_stage_result")
  expect(runtimeApiSource).toContain("workflow.skills_by_run_kind")
  expect(runtimeApiSource).toContain("contextWindowTokens")
  expect(workflowSource).toContain("skills_by_run_kind")
  expect(workflowSource).toContain('"openair-proposal"')
  expect(workflowSource).toContain('"research-stage-publication"')
  expect(runtimeApiSource).toContain(
    "mcp__llm4ad_stage__publish_research_revision",
  )
  expect(stagePublicationSkill).toContain("publication_schemas")
  expect(stagePublicationSkill).toContain("base_revision")
  expect(stagePublicationSkill).toContain("exact retry")
})

test("the formatting stage loads the vendored Typst skill and its doc mirror", () => {
  // The unified proposal method and vendored Typst syntax guide are both needed.
  expect(workflowSource).toContain('"typst-author"')
  expect(workflowSource).toContain('"openair-proposal"')
})

test("the vendored Typst skill ships its documentation and attribution", () => {
  // The skill is only useful if its docs actually reach the image: it works by
  // having the agent read `docs/` rather than recall the language, so a build
  // that drops the directory leaves the skill pointing at nothing.
  expect(taskDockerfileSource).toContain("/app/skills/typst-author")
  expect(taskDockerfileSource).not.toContain("typst-proposal-layout")

  // It must instruct the reader to consult the bundled docs, which is the whole
  // mechanism by which it prevents hallucinated syntax.
  expect(vendoredTypstSkillSource).toContain("docs/")
  expect(vendoredTypstAttribution).toContain("apcamargo/typst-skills")

  // The mirror must carry the reference that names list functions, since that
  // is the specific gap that produced the original compile error.
  expect(vendoredTypstSyntaxDoc).toContain("enum")
})

test("proposal methods share one installed Skill and retain OpenAIR_proposal attribution", () => {
  expect(openAirProposalAttribution).toContain(
    "https://github.com/Maxine-1520/OpenAIR_proposal",
  )
  expect(openAirProposalAttribution).toContain("write-key-problems")
  expect(taskDockerfileSource).toContain(
    "skills/openair-proposal                               /app/skills/openair-proposal",
  )
  expect(taskDockerfileSource).toContain("/app/skills/autorebuttal-workflow")
  expect(workflowSource).toContain('"proposal_innovation_plan"')
  expect(workflowSource).toContain('"proposal_foundation_feasibility"')
})

test("autorebuttal accepts complete review text without artificial limits", () => {
  expect(rebuttalBaselineSkill).toContain("not automatic generation blockers")
  expect(rebuttalBaselineSkill).toContain("not a prerequisite")
  expect(rebuttalInputContract).toContain("Markdown")
  expect(rebuttalInputContract).toContain("numeric limit")
  expect(rebuttalBaselineSkill).not.toContain("truncated")
  expect(rebuttalInputContract).not.toContain("truncated")
  expect(textareaSource).not.toContain("maxLength = 2000")
})

test("autorebuttal publishes useful author guidance instead of compliance logs", () => {
  expect(autoRebuttalSkill).toContain("open_placeholders")
  expect(rebuttalDraftingGuide).toContain("internal audit log")
  expect(rebuttalArtifactContracts).toContain("practical")
  expect(rebuttalArtifactContracts).toContain("specific author facts")
})

test("blocking final review returns to the owning stage without failing publication", () => {
  expect(generatedTypesSource).toContain("'ready' | 'stale' | 'needs_revision'")
  expect(nativeRuntimeSource).toContain('status === "needs_revision"')
  expect(nativeRuntimeSource).toContain("stageState.findings")
  expect(paperRouteSource).toContain('"needsRevision"')
  expect(nativeRuntimeSource).toMatch(
    /expected_iteration:\s*autoWorkflow\s*\? undefined\s*: stageState\?\.iteration/,
  )
  expect(paperRouteSource).toContain("stagePublished")
  expect(openAirProposalAttribution).toContain("review-and-return loop")
})

test("native agent SSE uses the streaming API proxy", () => {
  expect(nginxApiProxySource).toContain("proxy_buffering off;")
  expect(nginxApiProxySource).toContain("proxy_cache off;")
  expect(nginxApiProxySource).toContain("proxy_read_timeout 86400s;")
  expect(nginxApiProxySource).not.toContain("cloudcli/ws")
})

test("review intake directs pasted text to author-only controls", () => {
  expect(nativeRuntimeSource).not.toContain("useOpenReviewBrowser")
  expect(paperHooksSource).not.toContain("useOpenReviewBrowser")
  expect(editors).toContain('data-testid="rebuttal-add-review"')
  expect(zh.paper.workflow.stage.rebuttal_baselineHint).toContain("粘贴")
  expect(zh.paper.rebuttal.noReviewsDescription).toContain("右侧")
  expect(en.paper.workflow.stage.rebuttal_baselineHint).toContain("Add Review")
  expect(en.paper.rebuttal.noReviewsDescription).toContain("paste")
  expect(en.paper.rebuttal.noReviewsDescription).not.toContain("import")
  expect(rebuttalBaselineSkill).toContain("Add Review (添加 Review)")
  expect(rebuttalBaselineSkill).toContain("Never register it from chat")
  expect(rebuttalBaselineSkill).not.toContain("openreview.get_forum")
  expect(rebuttalInputContract).toContain(
    "Only the author may save or change review originals",
  )
  expect(runtimeApiSource).not.toContain("/runtime/reviews")
  expect(runtimeApiSource).not.toContain(
    "mcp__llm4ad_stage__record_reviewer_feedback",
  )
  expect(branches).toContain("report.original")
})

test("the task image contains only the native runtime bridge", () => {
  expect(taskDockerfileSource).toContain("agent_bridge_server.py")
  expect(taskDockerfileSource).toContain("/app/paper-agent/stage_bridge.py")
  expect(taskDockerfileSource).toContain(
    "/app/paper-agent/workspace-entrypoint.sh",
  )
  expect(taskDockerfileSource).not.toContain("/app/paper-agent/runner.py")
  expect(taskDockerfileSource).not.toContain("/app/paper-agent/interaction.py")
})

const typstFontsSource = await Bun.file(
  new URL("../src/components/Paper/typstFonts.ts", import.meta.url),
).text()
const typstFontFetchScript = await Bun.file(
  new URL("../scripts/fetch-typst-fonts.sh", import.meta.url),
).text()
const frontendDockerfileSource = await Bun.file(
  new URL("../Dockerfile", import.meta.url),
).text()
const typstPreviewSource = await Bun.file(
  new URL("../src/components/Paper/TypstLivePreview.tsx", import.meta.url),
).text()
const vendoredTypstSkillSource = await Bun.file(
  new URL("../../../skills/typst-author/SKILL.md", import.meta.url),
).text()
const vendoredTypstAttribution = await Bun.file(
  new URL("../../../skills/typst-author/ATTRIBUTION.md", import.meta.url),
).text()
const openAirProposalAttribution = await Bun.file(
  new URL("../../../skills/openair-proposal/ATTRIBUTION.md", import.meta.url),
).text()
const rebuttalBaselineSkill = await Bun.file(
  new URL(
    "../../../skills/autorebuttal/references/rebuttal-baseline.md",
    import.meta.url,
  ),
).text()
const rebuttalInputContract = await Bun.file(
  new URL(
    "../../../skills/autorebuttal/shared/references/input-contract.md",
    import.meta.url,
  ),
).text()
const autoRebuttalSkill = await Bun.file(
  new URL(
    "../../../skills/autorebuttal/references/autorebuttal.md",
    import.meta.url,
  ),
).text()
const rebuttalDraftingGuide = await Bun.file(
  new URL(
    "../../../skills/autorebuttal/shared/references/drafting-and-compliance.md",
    import.meta.url,
  ),
).text()
const rebuttalArtifactContracts = await Bun.file(
  new URL(
    "../../../skills/autorebuttal/shared/references/artifact-contracts.md",
    import.meta.url,
  ),
).text()
const vendoredTypstSyntaxDoc = await Bun.file(
  new URL(
    "../../../skills/typst-author/docs/reference/language/syntax.md",
    import.meta.url,
  ),
).text()

test("typst preview registers extra fonts with the compiler", () => {
  // The preview compiles in the browser through typst.ts, which reads no system
  // fonts. A font the templates name but the compiler never registers renders a
  // fallback and logs `unknown font family`, so the registration is what makes
  // the declared fallback chains real.
  expect(typstPreviewSource).toContain("TYPST_EXTRA_FONTS")
  expect(typstPreviewSource).toContain("loadFonts")
  // Added alongside the defaults, not instead of them.
  expect(typstPreviewSource).toContain("preloadFontAssets")
})

test("typst extra fonts are self-hosted from pinned upstream assets", () => {
  // The two asset repositories do not hold the same files, and their main branch
  // holds more than the pinned tag does. A face listed from the wrong repo or
  // tag 404s at compile time and never loads, silently reintroducing the
  // warnings this list exists to remove.
  const urls = [...typstFontsSource.matchAll(/\$\{TYPST_FONT_BASE\}([^`]+)`/g)]
  expect(urls.length).toBeGreaterThan(0)
  expect(typstFontsSource).toContain(
    'export const TYPST_FONT_BASE = "/typst-fonts/"',
  )
  for (const match of urls) {
    expect(match[1]).toMatch(/\.(otf|ttf)$/)
  }
  expect(typstFontFetchScript).toContain("typst-assets@v0.13.1")
  expect(typstFontFetchScript).toContain("typst-dev-assets@v0.13.1")
  expect(typstFontFetchScript).toContain("sha256sum")
  // Bold CJK is the specific gap in the typst.ts defaults, so its absence would
  // mean Chinese headings fall back again.
  expect(typstFontsSource).toContain("NotoSerifCJKsc-Bold.otf")
})

test("frontend builds reuse the verified Typst font cache", () => {
  expect(typstFontFetchScript).toContain("TYPST_FONT_CACHE_DIR")
  expect(frontendDockerfileSource).toContain(
    "COPY src/frontend/scripts/fetch-typst-fonts.sh /app/scripts/",
  )
  expect(frontendDockerfileSource).toContain("id=llm4ad-typst-fonts")
  expect(frontendDockerfileSource).toContain("sharing=locked")
  expect(
    frontendDockerfileSource.indexOf("id=llm4ad-typst-fonts"),
  ).toBeLessThan(frontendDockerfileSource.indexOf("COPY ./src/frontend /app"))
})

test("frontend starts nginx directly without the stock entrypoint hooks", () => {
  expect(frontendDockerfileSource).toContain("ENTRYPOINT []")
  expect(frontendDockerfileSource).toContain(
    'CMD ["nginx", "-g", "daemon off;"]',
  )
  expect(frontendDockerfileSource).not.toContain(
    "10-listen-on-ipv6-by-default.sh",
  )
})

test("the document dock keeps the editor collapsed until asked for it", () => {
  // Reading the preview is the common case and changing the source is the
  // exception, so the editor must not claim space by default. It also has to be
  // re-openable and re-sizable, which is what the collapse toggle and the
  // group's separator provide.
  expect(paperRouteSource).toContain("editorCollapsed")
  expect(paperRouteSource).toContain("collapsible")
  expect(paperRouteSource).toContain("collapsedSize")
  // Remembered per workspace, so one proposal's layout does not leak into another.
  expect(paperRouteSource).toContain("editor-collapsed")
  expect(paperRouteSource).toContain("editor-height")
  // The collapse state is mirrored from the panel, which can also collapse by a
  // drag; deriving it only from the toggle would desync the two.
  expect(paperRouteSource).toContain("isCollapsed()")
})

test("the document dock file tree collapses independently of the editor", () => {
  // The tree and the editor are separate surfaces with separate reasons to be
  // open, so one collapsing must not change the other, and each remembers its
  // own state per workspace.
  expect(paperRouteSource).toContain("files-collapsed")
  expect(paperRouteSource).toContain("filesCollapsed")
  // The rail has to carry the control that reopens it, so the tree is collapsed
  // by width rather than unmounted.
  expect(sourceNavigatorSource).toContain("collapseFiles")
  expect(sourceNavigatorSource).toContain("expandFiles")
})

test("the collapsed editor unmounts its code editor instead of hiding it", () => {
  // A collapsed panel is one header tall, so an editor left mounted inside it
  // would hold a CodeMirror instance and its document for a surface nobody is
  // looking at.
  expect(paperRouteSource).toContain("{!editorCollapsed && (")
})

test("native runtime boundary states are translated", () => {
  for (const locale of [zh, en]) {
    expect(locale.paper.runtime.title).toBeTruthy()
    expect(locale.paper.runtime.starting).toBeTruthy()
    expect(locale.paper.runtime.modelTitle).toBeTruthy()
    expect(locale.paper.runtime.prerequisiteTitle).toBeTruthy()
    expect(locale.paper.runtime.unavailableTitle).toBeTruthy()
    expect(locale.paper.runtime.stageHint).toBeTruthy()
    expect(locale.paper.runtime.artifactCount).toBeTruthy()
    expect(locale.paper.runtime.artifactPending).toBeTruthy()
  }
})
