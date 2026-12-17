import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import {
  Llm4AdPapersService,
  type PaperModelBindingUpdate,
  type ProviderResponse,
} from "../src/client"
import { AgentModelControls } from "../src/components/AgentBridge/AgentModelControls"
import { AgentSettingsDialog } from "../src/components/AgentBridge/AgentSettingsDialog"
import { AgentSettingsEditor } from "../src/components/AgentBridge/AgentSettingsEditor"
import {
  type AgentSettingsController,
  useAgentSettingsController,
} from "../src/hooks/useAgentSettingsController"
import {
  type EmbeddedModelControls,
  useEmbeddedModelBinding,
} from "../src/hooks/useEmbeddedModelBinding"
import { paperWorkspaceKeys } from "../src/hooks/usePapers"
import {
  researchModelSelection,
  researchPreferencesSelection,
} from "../src/lib/researchModels"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}))
const providers = [
  { id: "p1", type: "anthropic", name: "Provider", model: "model-a;model-b" },
] as ProviderResponse[]
const defaultBinding: PaperModelBindingUpdate = {
  provider_id: "p1",
  model_name: "model-a",
  context_window_tokens: 128000,
  max_output_tokens: 16384,
}
let current: AgentSettingsController
let controls: EmbeddedModelControls
let otherControls: EmbeddedModelControls
let queryClient: QueryClient
let root: Root
let host: HTMLDivElement

type Props = {
  id?: string
  binding?: PaperModelBindingUpdate
  guidance?: string
  disabled?: boolean
  mode?: "editor" | "controls" | "dialog"
  onClose?: () => void
}
function View({
  id = "workspace-a",
  binding = defaultBinding,
  guidance = "",
  disabled = false,
  mode = "editor",
  onClose = () => {},
}: Props) {
  controls = useEmbeddedModelBinding(
    id,
    binding,
    { reply_language: "auto", additional_guidance: guidance },
    { disabled },
  )
  otherControls = useEmbeddedModelBinding(id, binding, {})
  current = useAgentSettingsController(controls, disabled)
  return createElement(
    "section",
    { "data-session": id },
    createElement("textarea", {
      "aria-label": "Unsent chat",
      defaultValue: "unfinished prompt",
      key: id,
    }),
    mode === "controls"
      ? createElement(AgentModelControls, {
          controls,
          disabled,
          onConfigureModel: onClose,
          onConfigurePreferences: onClose,
        })
      : mode === "dialog"
        ? createElement(AgentSettingsDialog, {
            controls,
            open: true,
            disabled,
            onClose,
          })
        : createElement(AgentSettingsEditor, {
            controls,
            controller: current,
            disabled,
            includeModel: true,
          }),
  )
}
async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  })
}
async function render(props: Props = {}) {
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(View, props),
      ),
    ),
  )
  await flush()
}
async function change(
  field: Parameters<AgentSettingsController["change"]>[0],
  value: string,
) {
  await act(async () => current.change(field, value as never))
}
function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { resolve, reject, promise }
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  host = document.createElement("div")
  document.body.append(host)
  root = createRoot(host)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  queryClient.setQueryData(["providers"], { items: providers, total: 1 })
  vi.spyOn(Llm4AdPapersService, "updateModelBinding").mockResolvedValue({
    ...defaultBinding,
    configured: true,
  })
  vi.spyOn(Llm4AdPapersService, "updateWorkspace").mockResolvedValue(
    {} as never,
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  queryClient.clear()
  host.remove()
})

test.each([
  [4096, 256],
  [4501, 777],
  [2000000, 256000],
  [4096, 256000],
])("accepts API-valid custom budgets %s/%s without a fabricated cross-field constraint", (context, output) => {
  const binding = {
    ...defaultBinding,
    context_window_tokens: context,
    max_output_tokens: output,
  }
  expect(researchModelSelection(binding, providers, defaultBinding)).toEqual(
    binding,
  )
})
test.each([
  [4095, 256],
  [2000001, 256],
  [4096, 255],
  [4096, 256001],
  [4096.5, 512],
  [4096, Number.NaN],
])("rejects out-of-schema budgets %s/%s", (context, output) => {
  expect(
    researchModelSelection(
      {
        ...defaultBinding,
        context_window_tokens: context,
        max_output_tokens: output,
      },
      providers,
      defaultBinding,
    ),
  ).toBeNull()
})
test("guidance uses the API character count; unavailable catalog choices are rejected", () => {
  expect(
    researchPreferencesSelection({
      reply_language: "zh",
      additional_guidance: "😀".repeat(4000),
    }),
  ).not.toBeNull()
  expect(
    researchPreferencesSelection({
      reply_language: "zh",
      additional_guidance: "x".repeat(4001),
    }),
  ).toBeNull()
  expect(
    researchModelSelection(
      { ...defaultBinding, model_name: "foreign" },
      providers,
      defaultBinding,
    ),
  ).toBeNull()
})
test("one editor exposes exact custom budgets, language and guidance with API constraints", async () => {
  await render({
    binding: {
      ...defaultBinding,
      context_window_tokens: 4501,
      max_output_tokens: 777,
    },
  })
  const fields = host.querySelectorAll<HTMLInputElement>('input[type="number"]')
  expect([...fields].map((field) => field.value)).toEqual(["4501", "777"])
  expect([fields[0].min, fields[0].max, fields[1].min, fields[1].max]).toEqual([
    "4096",
    "2000000",
    "256",
    "256000",
  ])
  expect(host.textContent).toContain("agentBridge.replyLanguage")
  expect(host.textContent).toContain("agentBridge.additionalGuidance")
  expect(host.querySelectorAll('button[type="submit"]')).toHaveLength(1)
  expect(host.querySelector('[aria-invalid="true"]')).toBeNull()
})
test("submission marks and focuses an invalid budget without saving", async () => {
  await render()
  await change("context_window_tokens", "4095")
  expect(host.querySelector('[aria-invalid="true"]')).toBeNull()
  await act(async () =>
    host
      .querySelector("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
  )
  expect(document.activeElement?.getAttribute("name")).toBe(
    "context_window_tokens",
  )
  expect(
    host
      .querySelector('[name="context_window_tokens"]')!
      .getAttribute("aria-invalid"),
  ).toBe("true")
  expect(host.textContent).toContain("agentBridge.settings.tokenRange")
  expect(Llm4AdPapersService.updateModelBinding).not.toHaveBeenCalled()
})
test("one save persists all changed fields and blocks same-tick duplicate saves", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateModelBinding).mockReturnValue(
    gate.promise as never,
  )
  await render()
  await change("context_window_tokens", "4501")
  await change("max_output_tokens", "777")
  await change("reply_language", "zh")
  await change("additional_guidance", "Be precise")
  let first!: Promise<boolean>
  let second!: Promise<boolean>
  await act(async () => {
    first = current.save()
    second = current.save()
  })
  expect(await second).toBe(false)
  expect(current.saving).toBe(true)
  expect(Llm4AdPapersService.updateModelBinding).toHaveBeenCalledTimes(1)
  expect(
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
  ).toBe(true)
  await act(async () => {
    gate.resolve({} as never)
    await first
  })
  expect(Llm4AdPapersService.updateWorkspace).toHaveBeenCalledWith({
    workspaceId: "workspace-a",
    requestBody: {
      conversation_preferences: {
        reply_language: "zh",
        additional_guidance: "Be precise",
      },
    },
  })
  expect(current.dirty).toBe(false)
})
test("save failures retain drafts, show an inline error and allow retry", async () => {
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockRejectedValue(
    new Error("offline"),
  )
  await render()
  await change("additional_guidance", "keep this draft")
  await act(async () => {
    expect(await current.save()).toBe(false)
  })
  expect(current.draft.additional_guidance).toBe("keep this draft")
  expect(current.saving).toBe(false)
  expect(host.textContent).toContain("paper.preferences.saveFailed")
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockResolvedValue({} as never)
  await act(async () => {
    expect(await current.save()).toBe(true)
  })
  expect(current.error).toBe("")
})
test("a pending save cannot close or overwrite another workspace editor", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockReturnValue(
    gate.promise as never,
  )
  const closeA = vi.fn()
  await render()
  await change("additional_guidance", "workspace A draft")
  let pending!: Promise<boolean>
  await act(async () => {
    pending = current.save(closeA)
  })
  await render({ id: "workspace-b", guidance: "B saved" })
  await change("additional_guidance", "workspace B draft")
  expect(current.locked).toBe(false)
  await act(async () => {
    gate.resolve({} as never)
    await pending
  })
  expect(closeA).not.toHaveBeenCalled()
  expect(current.workspaceId).toBe("workspace-b")
  expect(current.draft.additional_guidance).toBe("workspace B draft")
  await render()
  expect(current.draft.additional_guidance).toBe("workspace A draft")
})
test("a save failure stays in its original workspace", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockReturnValue(
    gate.promise as never,
  )
  await render()
  await change("additional_guidance", "A")
  let pending!: Promise<boolean>
  await act(async () => {
    pending = current.save()
  })
  await render({ id: "workspace-b" })
  await act(async () => {
    gate.reject(new Error("offline"))
    await pending
  })
  expect(current.error).toBe("")
  expect(controls.metadata.modelError).toBe("")
  await render()
  expect(current.error).toBe("paper.preferences.saveFailed")
})
test("dirty drafts detect remote changes to any field and require explicit reload", async () => {
  await render()
  await change("additional_guidance", "local guidance")
  await render({ binding: { ...defaultBinding, context_window_tokens: 64000 } })
  expect(current.conflict).toBe(true)
  expect(current.draft.additional_guidance).toBe("local guidance")
  expect(host.textContent).toContain("agentBridge.settings.remoteChanged")
  await act(async () => {
    expect(await current.save()).toBe(false)
  })
  expect(Llm4AdPapersService.updateWorkspace).not.toHaveBeenCalled()
  await act(async () => current.reload())
  expect(current.conflict).toBe(false)
  expect(current.draft.context_window_tokens).toBe("64000")
  expect(current.draft.additional_guidance).toBe("")
})
test("clean editors follow remote values; dirty drafts survive workspace navigation", async () => {
  await render()
  await render({ guidance: "remote value" })
  expect(current.draft.additional_guidance).toBe("remote value")
  await change("max_output_tokens", "888")
  await render({ id: "workspace-b" })
  expect(current.draft.max_output_tokens).toBe("16384")
  await render({ guidance: "remote value" })
  expect(current.draft.max_output_tokens).toBe("888")
})
test.each([
  "preparing",
  "running",
  "cancelling",
  "evolution",
])("%s locks model selection, fields and parent saves", async () => {
  await render({ disabled: true })
  expect(
    [...host.querySelectorAll<HTMLInputElement>("input")].every(
      (input) => input.disabled,
    ),
  ).toBe(true)
  expect(
    host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled,
  ).toBe(true)
  await act(async () => {
    expect(await current.save()).toBe(false)
  })
  await act(async () => {
    await expect(
      controls.saveSettings({ binding: defaultBinding }),
    ).rejects.toThrow("agentBridge.settings.locked")
  })
  await render({ disabled: true, mode: "controls" })
  expect(
    host.querySelector<HTMLButtonElement>('[aria-label="agentBridge.model"]')!
      .disabled,
  ).toBe(true)
  expect(
    host.querySelector<HTMLButtonElement>(
      '[aria-label="agentBridge.settings.title"]',
    )!.disabled,
  ).toBe(true)
  expect(Llm4AdPapersService.updateModelBinding).not.toHaveBeenCalled()
})
test("configured controls have one picker and one settings entry without handoff buttons", async () => {
  await render({ mode: "controls" })
  expect(
    host.querySelectorAll('[aria-label="agentBridge.model"]'),
  ).toHaveLength(1)
  expect(
    host.querySelectorAll('[aria-label="agentBridge.settings.title"]'),
  ).toHaveLength(1)
  expect(host.querySelector('[aria-label="paper.model.configure"]')).toBeNull()
  expect(host.textContent).not.toContain("agentBridge.moreSettings")
  expect(host.textContent).not.toContain("agentBridge.contextSettings")
})
test("immediate model failure shows inline and preserves unsent chat and session identity", async () => {
  vi.mocked(Llm4AdPapersService.updateModelBinding).mockRejectedValue(
    new Error("network"),
  )
  await render({ mode: "controls" })
  const chat = host.querySelector('textarea[aria-label="Unsent chat"]')
  await act(async () =>
    controls.selectModel({ ...defaultBinding, model_name: "model-b" }),
  )
  await flush()
  expect(host.textContent).toContain("paper.model.switchFailed")
  expect(host.querySelector('textarea[aria-label="Unsent chat"]')).toBe(chat)
  expect((chat as HTMLTextAreaElement).value).toBe("unfinished prompt")
  expect(host.querySelector("section")!.dataset.session).toBe("workspace-a")
})
test("separate composer and recovery hooks share the workspace save guard", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateModelBinding).mockReturnValue(
    gate.promise as never,
  )
  await render()
  let first!: Promise<void>
  await act(async () => {
    first = controls.saveSettings({
      binding: { ...defaultBinding, model_name: "model-b" },
    })
    await expect(
      otherControls.saveSettings({ binding: defaultBinding }),
    ).rejects.toThrow("agentBridge.settings.locked")
  })
  expect(Llm4AdPapersService.updateModelBinding).toHaveBeenCalledTimes(1)
  await act(async () => {
    gate.resolve({} as never)
    await first
  })
})
test("recovery uses the same settings fields and handles save errors without closing", async () => {
  const onClose = vi.fn()
  vi.mocked(Llm4AdPapersService.updateModelBinding).mockRejectedValue(
    new Error("network"),
  )
  await render({ mode: "dialog", onClose })
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.querySelectorAll('input[type="number"]')).toHaveLength(2)
  expect(dialog.textContent).toContain("agentBridge.additionalGuidance")
  await act(async () =>
    controls.selectModel({ ...defaultBinding, model_name: "model-b" }),
  )
  await flush()
  expect(dialog.textContent).toContain("paper.model.switchFailed")
  expect(onClose).not.toHaveBeenCalled()
})
test("successful saves invalidate only their owning workspace detail", async () => {
  const invalidate = vi.spyOn(queryClient, "invalidateQueries")
  await render()
  await act(async () =>
    controls.saveSettings({
      preferences: { reply_language: "en", additional_guidance: "" },
    }),
  )
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: paperWorkspaceKeys.detail("workspace-a"),
  })
  expect(invalidate).not.toHaveBeenCalledWith({
    queryKey: paperWorkspaceKeys.all,
  })
})

test("remote changes during an in-flight save keep the editor open and its conflict visible", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockReturnValue(
    gate.promise as never,
  )
  const close = vi.fn()
  await render()
  await act(async () => current.setOpen(true))
  await change("additional_guidance", "my guidance")
  let pending!: Promise<boolean>
  await act(async () => {
    pending = current.save(close)
  })
  await render({ guidance: "another window" })
  await act(async () => {
    gate.resolve({} as never)
    await pending
  })
  expect(current.conflict).toBe(true)
  expect(current.open).toBe(true)
  expect(current.draft.additional_guidance).toBe("my guidance")
  expect(close).not.toHaveBeenCalled()
})

test("a running transition locks an already open dirty editor without discarding its draft", async () => {
  await render()
  await act(async () => current.setOpen(true))
  await change("additional_guidance", "unfinished settings")
  await render({ disabled: true })
  expect(current.open).toBe(true)
  expect(current.draft.additional_guidance).toBe("unfinished settings")
  await act(async () => {
    expect(await current.save()).toBe(false)
  })
  expect(Llm4AdPapersService.updateWorkspace).not.toHaveBeenCalled()
  await render()
  expect(current.locked).toBe(false)
  expect(current.draft.additional_guidance).toBe("unfinished settings")
})

test("an acknowledged normalized save does not cause a false remote conflict", async () => {
  const gate = deferred<never>()
  vi.mocked(Llm4AdPapersService.updateWorkspace).mockReturnValue(
    gate.promise as never,
  )
  await render()
  await change("additional_guidance", "  normalized guidance  ")
  let pending!: Promise<boolean>
  await act(async () => {
    pending = current.save()
  })
  await render({ guidance: "normalized guidance" })
  await act(async () => {
    gate.resolve({} as never)
    expect(await pending).toBe(true)
  })
  expect(current.conflict).toBe(false)
  expect(current.dirty).toBe(false)
})

test("confirmed settings update the owning cache immediately without replacing other workspace data", async () => {
  queryClient.setQueryData(paperWorkspaceKeys.detail("workspace-a"), {
    id: "workspace-a",
    title: "My research",
    source_versions: ["unchanged"],
  })
  queryClient.setQueryData(paperWorkspaceKeys.detail("workspace-b"), {
    id: "workspace-b",
    analysis_model_name: "B model",
  })
  await render()
  await act(async () =>
    controls.saveSettings({
      binding: { ...defaultBinding, model_name: "model-b" },
    }),
  )
  expect(
    queryClient.getQueryData(paperWorkspaceKeys.detail("workspace-a")),
  ).toMatchObject({
    id: "workspace-a",
    title: "My research",
    source_versions: ["unchanged"],
    analysis_model_name: "model-b",
    analysis_context_window_tokens: 128000,
  })
  expect(
    queryClient.getQueryData(paperWorkspaceKeys.detail("workspace-b")),
  ).toEqual({ id: "workspace-b", analysis_model_name: "B model" })
})
