import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  type Browser,
  chromium,
  expect,
  type Locator,
  type Page,
} from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const workspaceId = "11111111-2222-4333-8444-555555555555"
const sessionId = `${workspaceId.replace(/-/g, "")}-formatting`
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
const root = fileURLToPath(new URL("..", import.meta.url))
type Row = {
  id: string
  role: string
  content?: unknown
  kind?: string
  [key: string]: unknown
}
let messages: Row[] = []
let active: { turn_id: string; state: string } | null = null
let runtimeStatus: Record<string, unknown> | null = null
let interactions: Record<string, unknown>[] = []
let legacyDraft: string | null = null
let cursor = 0
let configCount = 0
let holdConfig = false
let holdSend = false
let holdHistory = false
let failLatestHistory = false
let historyPageSize: number | null = null
let historyRevision = 0
let holdOlder = false
let historyFailures = 0
let historyRequests: (number | null)[] = []
let olderRequestsActive = 0
let maxOlderRequestsActive = 0
let historyInputPhase = "initial"
let historyRequestLifecycle: Record<string, unknown>[] = []
let releases: (() => void)[] = []
let sends: Record<string, unknown>[] = []
let cancels: string[] = []
let answers: Record<string, unknown>[] = []
let turnReads: string[] = []
let holdTurnRead = false
const outcomes = new Map<
  string,
  {
    turn_id: string
    state: string
    withdrawn: boolean
    withdrawn_text: string | null
  }
>()
const streams = new Set<ServerResponse>()
const snapshot = (before?: number) => {
  const ordered = messages.map((message, index) => ({
    ordinal: index + 1,
    ...message,
  }))
  const available =
    before == null
      ? ordered
      : ordered.filter((message) => message.ordinal < before)
  const page =
    historyPageSize == null ? available : available.slice(-historyPageSize)
  const hasMore = page.length < available.length
  return {
    session_id: sessionId,
    messages: page,
    active_turn: active,
    runtime_status: runtimeStatus,
    interactions,
    cursor,
    history_revision: historyRevision,
    has_more: hasMore,
    before: hasMore ? page[0].ordinal : null,
    legacy_draft: legacyDraft,
  }
}
const release = () => {
  const current = releases
  releases = []
  current.forEach((resolve) => {
    resolve()
  })
}
const waitGate = () => new Promise<void>((resolve) => releases.push(resolve))
function emit(event: Record<string, unknown>) {
  const frame = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    turn_id: active?.turn_id ?? "",
    ...event,
    seq: ++cursor,
  }
  for (const stream of streams)
    stream.write(
      `id: ${cursor}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
    )
}
function finish(withdrawn: boolean) {
  const turnId = active!.turn_id
  const text = String(messages.find((row) => row.id === turnId)?.content ?? "")
  if (withdrawn) messages = messages.filter((row) => row.turn_id !== turnId)
  active = null
  outcomes.set(turnId, {
    turn_id: turnId,
    state: "cancelled",
    withdrawn,
    withdrawn_text: withdrawn ? text : null,
  })
  emit({
    type: "turn_finished",
    turn_id: turnId,
    state: "cancelled",
    withdrawn,
    withdrawn_text: withdrawn ? text : undefined,
  })
}
async function bodyOf(request: AsyncIterable<Buffer>) {
  let raw = ""
  for await (const chunk of request) raw += chunk
  return raw ? JSON.parse(raw) : {}
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-agent-ui-"))
  const app = await transformWithEsbuild(
    `
    import React, {useEffect,useState} from 'react'
    import {createRoot} from 'react-dom/client'
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
    import Runtime from '@/components/Paper/PaperNativeRuntime'
    import {OpenAPI} from '@/client'
    import i18n from '@/i18n'
    import '@/index.css'
    OpenAPI.BASE=location.origin; OpenAPI.TOKEN='native-ui-test';
    localStorage.setItem('access_token','native-ui-test');
    i18n.changeLanguage(new URLSearchParams(location.search).get('lang') || 'en');
    window.uiEvidence={accepted:[],cancelled:[],conversations:[],rewinds:0,artifacts:[]};
    const client = new QueryClient({defaultOptions:{queries:{retry:false}}}); window.uiQueryClient=client;
    function App(){
      const [props,setProps]=useState({workspaceId:'${workspaceId}',stage:'formatting',modelReady:true,prerequisiteReady:true,profileKey:'profile-a',artifactPaths:[],modelName:'Research model',modelProviderId:'provider-a',contextWindowTokens:131072,maxOutputTokens:32768,conversationPreferences:{reply_language:'auto',additional_guidance:''},conversationFirst:true,guidance:{title:'Plan the next experiment',description:'Work with the assistant to read, write, and refine your research.',examples:[]}});
      useEffect(()=>{const update=e=>setProps(old=>({...old,...e.detail}));window.addEventListener('native-props',update);return()=>window.removeEventListener('native-props',update)},[]);
      return <QueryClientProvider client={client}><main style={{height:'100dvh',display:'flex',maxWidth:900,margin:'0 auto',border:'1px solid var(--border)'}}><Runtime {...props} onConfigureModel={()=>{}} onConfigurePreferences={()=>{}} onRequestAccepted={id=>window.uiEvidence.accepted.push(id)} onRequestCancelled={id=>{window.uiEvidence.cancelled.push(id);setProps(old=>({...old,pendingRequest:null}))}} onConversationState={state=>window.uiEvidence.conversations.push(state)} onConversationRewind={()=>window.uiEvidence.rewinds++} onOpenArtifact={path=>window.uiEvidence.artifacts.push(path)} /></main></QueryClientProvider>
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `,
    "agent-native-fixture.tsx",
    { loader: "tsx", jsx: "automatic" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-dom/client",
        "@tanstack/react-query",
        "@tanstack/react-virtual",
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
        "axios",
        "@radix-ui/react-popover",
        "@radix-ui/react-portal",
        "zod",
        "react-markdown",
        "clsx",
        "tailwind-merge",
        "rehype-highlight",
        "rehype-katex",
        "remark-gfm",
        "remark-math",
        "next-themes",
        "mermaid",
        "sonner",
      ],
    },
    resolve: { alias: { "@": `${root}/src` } },
    plugins: [
      tailwindcss(),
      {
        name: "native-agent-ui-fixture",
        resolveId(id) {
          if (id === "virtual:native-ui") return "\0native-ui"
        },
        load(id) {
          if (id === "\0native-ui") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            const url = new URL(request.url ?? "/", "http://localhost")
            if (url.pathname === "/native-ui") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__native-ui"></script></body></html>',
              )
              return
            }
            if (!url.pathname.startsWith("/api/")) {
              next()
              return
            }
            const json = (value: unknown) => {
              response.setHeader("Content-Type", "application/json")
              response.end(JSON.stringify(value))
            }
            if (url.pathname.endsWith("/agent/events")) {
              response.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
              })
              response.write("event: connected\ndata: {}\n\n")
              streams.add(response)
              request.on("close", () => streams.delete(response))
              return
            }
            if (url.pathname.endsWith("/agent/messages")) {
              const before = url.searchParams.has("before")
                ? Number(url.searchParams.get("before"))
                : undefined
              historyRequests.push(before ?? null)
              if (before != null) {
                olderRequestsActive++
                maxOlderRequestsActive = Math.max(
                  maxOlderRequestsActive,
                  olderRequestsActive,
                )
                historyRequestLifecycle.push({
                  event: "start",
                  before,
                  phase: historyInputPhase,
                  active: olderRequestsActive,
                })
              }
              if (holdHistory) await waitGate()
              if (before != null && holdOlder) {
                historyRequestLifecycle.push({
                  event: "gate",
                  before,
                  phase: historyInputPhase,
                })
                await waitGate()
              }
              if (
                (before == null && failLatestHistory) ||
                (before != null && historyFailures > 0)
              ) {
                if (before != null) historyFailures--
                response.statusCode = 503
                json({ detail: "Temporary history page failure" })
              } else json(snapshot(before))
              if (before != null) {
                olderRequestsActive--
                historyRequestLifecycle.push({
                  event: "resolved",
                  before,
                  phase: historyInputPhase,
                  active: olderRequestsActive,
                })
              }
              return
            }
            if (url.pathname.endsWith("/agent/session")) {
              configCount++
              if (holdConfig) await waitGate()
              json({ session_id: sessionId })
              return
            }
            if (
              request.method === "GET" &&
              url.pathname.includes("/agent/turns/")
            ) {
              const turnId = url.pathname.split("/").pop()!
              turnReads.push(turnId)
              if (holdTurnRead) await waitGate()
              const outcome = outcomes.get(turnId)
              if (!outcome) response.statusCode = 404
              json(outcome ?? { detail: "Turn not found" })
              return
            }
            if (url.pathname.endsWith("/agent/turns")) {
              const body = await bodyOf(request)
              sends.push(body)
              if (holdSend) await waitGate()
              const turnId = body.turn_id
              if (body.replace_message_id) {
                if (body.expected_history_revision !== historyRevision) {
                  response.statusCode = 409
                  json({
                    detail: {
                      code: "HISTORY_REVISION_MISMATCH",
                      message:
                        "Conversation history changed; refresh before editing",
                      retryable: false,
                    },
                  })
                  return
                }
                messages = messages.slice(
                  0,
                  messages.findIndex(
                    (row) => row.id === body.replace_message_id,
                  ),
                )
                historyRevision++
                emit({
                  type: "history_reset",
                  history_revision: historyRevision,
                })
              }
              messages = [
                ...messages,
                {
                  id: turnId,
                  role: "user",
                  content: body.text,
                  turn_id: turnId,
                },
              ]
              active = { turn_id: turnId, state: "accepted" }
              outcomes.set(turnId, {
                turn_id: turnId,
                state: "accepted",
                withdrawn: false,
                withdrawn_text: null,
              })
              legacyDraft = null
              emit({ type: "message", message: messages[messages.length - 1] })
              emit({ type: "turn_started", state: "accepted" })
              response.statusCode = 202
              json({ turn_id: turnId, state: "accepted", created: true })
              return
            }
            if (url.pathname.endsWith("/agent/cancel")) {
              const body = await bodyOf(request)
              cancels.push(body.turn_id)
              if (active?.turn_id === body.turn_id) {
                active = { ...active, state: "cancelling" }
                emit({ type: "turn_cancelling" })
              }
              json({ cancelled: active?.turn_id === body.turn_id })
              return
            }
            if (url.pathname.includes("/agent/interactions/")) {
              const body = await bodyOf(request)
              answers.push(body)
              const id = url.pathname.split("/").pop()
              interactions = interactions.filter((entry) => entry.id !== id)
              emit({ type: "interaction_answered", interaction_id: id })
              json({ answered: true })
              return
            }
            if (url.pathname.includes("providers")) {
              json({
                items: [
                  {
                    id: "provider-a",
                    name: "Research provider",
                    type: "anthropic",
                    model: "Research model;Second model",
                  },
                ],
                count: 1,
              })
              return
            }
            json({})
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false },
  })
  await server.listen()
  const address = server.httpServer!.address()
  assert(address && typeof address === "object")
  origin = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
    headless: true,
  })
})
after(async () => {
  release()
  for (const stream of streams) stream.end()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function setup(
  options: {
    legacy?: string
    rows?: Row[]
    historyHold?: boolean
    historyFailure?: boolean
    modelReady?: boolean
    lang?: string
    pageSize?: number
    hasTouch?: boolean
    olderHold?: boolean
    activity?: { turn_id: string; state: string }
    progress?: Record<string, unknown>
  } = {},
) {
  for (const stream of streams) stream.end()
  streams.clear()
  release()
  messages = options.rows ?? []
  historyPageSize = options.pageSize ?? null
  historyRevision = 0
  holdOlder = options.olderHold ?? false
  historyFailures = 0
  historyRequests = []
  olderRequestsActive = 0
  maxOlderRequestsActive = 0
  historyInputPhase = "initial"
  historyRequestLifecycle = []
  active = options.activity ?? null
  runtimeStatus = options.progress ?? null
  interactions = []
  legacyDraft = options.legacy ?? null
  cursor = 0
  configCount = 0
  holdConfig = false
  holdSend = false
  holdHistory = options.historyHold ?? false
  failLatestHistory = options.historyFailure ?? false
  sends = []
  cancels = []
  answers = []
  turnReads = []
  holdTurnRead = false
  outcomes.clear()
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    hasTouch: options.hasTouch ?? false,
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`${origin}/native-ui?lang=${options.lang ?? "en"}`)
  await expect(page.getByTestId("agent-bridge")).toBeVisible()
  await expect.poll(() => configCount).toBeGreaterThan(0)
  await expect
    .poll(() => page.evaluate("window.uiQueryClient.isFetching()"))
    .toBe(0)
  if (!holdHistory) await expect.poll(() => streams.size).toBeGreaterThan(0)
  if (options.modelReady === false) await props(page, { modelReady: false })
  return {
    page,
    context,
    errors,
    input: page.getByRole("textbox", {
      name: options.lang === "zh" ? "消息" : "Message",
      exact: true,
    }),
  }
}
async function props(page: Page, value: Record<string, unknown>) {
  await page.evaluate(
    (detail) =>
      window.dispatchEvent(new CustomEvent("native-props", { detail })),
    value,
  )
}

for (const lang of ["en", "zh"]) {
  test(`text-only composer preserves a rejected command and accepts prose mentioning it (${lang})`, async () => {
    const { page, context, input, errors } = await setup({ lang })
    const errorText =
      lang === "zh"
        ? "请用普通文字描述需求，不支持以 / 开头的命令。"
        : "Enter an ordinary text message. Commands starting with / are not supported."
    try {
      const prepared = configCount
      await input.fill(" \n/compact")
      await expect(page.getByText(errorText, { exact: true })).toHaveCount(0)
      await input.press("Enter")
      await expect(page.getByRole("alert")).toHaveText(errorText)
      await expect(input).toHaveValue(" \n/compact")
      await expect(input).toHaveAttribute("aria-invalid", "true")
      await expect(page.locator(".agent-stop")).toHaveCount(0)
      assert.equal(sends.length, 0)
      assert.equal(configCount, prepared)
      assert.equal(messages.length, 0)
      const prose = "请解释 /compact 的含义，作为普通文本讨论。"
      await input.fill(prose)
      await expect(page.getByRole("alert")).toHaveCount(0)
      await expect(input).not.toHaveAttribute("aria-invalid", "true")
      await input.press("Enter")
      await expect.poll(() => sends.length).toBe(1)
      assert.equal(sends[0].text, prose)
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}

test("text-only inline editing retains its target, revision and the separate ordinary draft", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      { id: "text-policy-user", role: "user", content: "Original request" },
      {
        id: "text-policy-answer",
        role: "assistant",
        content: "Retained answer",
      },
    ],
  })
  try {
    await input.fill("Independent ordinary draft")
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    const editor = page.getByRole("textbox", {
      name: "Edit historical message",
      exact: true,
    })
    const before = await savedEditDraft(page)
    const prepared = configCount
    await editor.fill("\ufeff /custom-skill")
    await page
      .getByRole("button", { name: "Save and resend", exact: true })
      .click()
    await expect(page.getByRole("alert")).toHaveText(
      "Enter an ordinary text message. Commands starting with / are not supported.",
    )
    await expect(editor).toHaveValue("\ufeff /custom-skill")
    await expect(input).toHaveValue("Independent ordinary draft")
    await expect(
      page.getByText("Retained answer", { exact: true }),
    ).toBeVisible()
    const saved = await savedEditDraft(page)
    assert.equal(saved.replaceMessageId, before.replaceMessageId)
    assert.equal(saved.expectedHistoryRevision, before.expectedHistoryRevision)
    assert.equal(configCount, prepared)
    assert.equal(sends.length, 0)
    assert.equal(historyRevision, 0)
    await expect(page.locator(".agent-stop")).toHaveCount(0)
    await editor.fill("Revised ordinary text")
    await expect(page.getByRole("alert")).toHaveCount(0)
    await page
      .getByRole("button", { name: "Save and resend", exact: true })
      .click()
    await expect.poll(() => sends.length).toBe(1)
    assert.equal(sends[0].replace_message_id, "text-policy-user")
    assert.equal(sends[0].expected_history_revision, 0)
    await expect(input).toHaveValue("Independent ordinary draft")
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

async function openDisclosure(disclosure: Locator) {
  await expect(disclosure).toHaveCount(1)
  await expect(disclosure).toHaveAttribute("aria-expanded", /^(true|false)$/)
  if ((await disclosure.getAttribute("aria-expanded")) === "false")
    await disclosure.click()
  await expect(disclosure).toHaveAttribute("aria-expanded", "true")
}

async function openToolDetails(page: Page, callId: string) {
  const call = page.locator(`[data-agent-call][data-tool-call-id='${callId}']`)
  await openDisclosure(call.locator("[data-agent-call-trigger]"))
  return call
}

async function savedDraft(page: Page, edit = false) {
  return page.evaluate(
    ({ workspace, session, editLane }) => {
      const key = `llm4ad:agent-draft:${workspace}:${session}${editLane ? ":edit" : ""}`
      const tab = sessionStorage.getItem("llm4ad:agent-draft-tab")
      const raw =
        sessionStorage.getItem(key) ?? localStorage.getItem(`${key}:tab:${tab}`)
      return raw ? JSON.parse(raw) : null
    },
    { workspace: workspaceId, session: sessionId, editLane: edit },
  )
}

async function savedEditDraft(page: Page) {
  return savedDraft(page, true)
}

type WheelReadingFrame = {
  time: number
  gesture: number
  reason: string
  top: number
  height: number
  viewport: number
  mounted: number
  first: { id: string; index: number; offset: number; height: number } | null
}
type WheelReadingTrace = {
  gesture: number
  frames: WheelReadingFrame[]
  wheels: { time: number; delta: number; nested: boolean; tag: string }[]
  commands: { time: number; args: unknown[]; stack: string }[]
}
type WheelReadingProbe = WheelReadingTrace & {
  stop: () => WheelReadingTrace
}

async function startWheelReadingTrace(page: Page) {
  await page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>(
      '[role="log"][aria-label="Conversation history"]',
    )!
    const trace: WheelReadingTrace = {
      gesture: 0,
      frames: [],
      wheels: [],
      commands: [],
    }
    const frame = (reason: string) => {
      const bounds = viewport.getBoundingClientRect()
      const rows = Array.from(
        viewport.querySelectorAll<HTMLElement>("[data-agent-row]"),
      )
      const first = rows.find((row) => {
        const rect = row.getBoundingClientRect()
        return rect.bottom > bounds.top && rect.top < bounds.bottom
      })
      const rect = first?.getBoundingClientRect()
      trace.frames.push({
        time: performance.now(),
        gesture: trace.gesture,
        reason,
        top: viewport.scrollTop,
        height: viewport.scrollHeight,
        viewport: viewport.clientHeight,
        mounted: rows.length,
        first:
          first && rect
            ? {
                id: first.dataset.agentRow!,
                index: Number(first.getAttribute("aria-posinset")),
                offset: rect.top - bounds.top,
                height: rect.height,
              }
            : null,
      })
    }
    const original = viewport.scrollTo
    viewport.scrollTo = (...args: unknown[]) => {
      trace.commands.push({
        time: performance.now(),
        args,
        stack: new Error().stack?.split("\n").slice(1, 6).join("\n") ?? "",
      })
      Reflect.apply(original, viewport, args)
    }
    const wheel = (event: WheelEvent) => {
      if (!event.composedPath().includes(viewport)) return
      trace.wheels.push({
        time: performance.now(),
        delta: event.deltaY,
        nested:
          event.target instanceof Element &&
          Boolean(event.target.closest(".agent-activity-body")),
        tag: event.target instanceof Element ? event.target.tagName : "",
      })
    }
    const scroll = () => frame("scroll")
    document.addEventListener("wheel", wheel, { capture: true, passive: true })
    viewport.addEventListener("scroll", scroll, { passive: true })
    let raf = 0
    const sample = () => {
      frame("animation")
      raf = requestAnimationFrame(sample)
    }
    const probe: WheelReadingProbe = Object.assign(trace, {
      stop: () => {
        cancelAnimationFrame(raf)
        document.removeEventListener("wheel", wheel, true)
        viewport.removeEventListener("scroll", scroll)
        viewport.scrollTo = original
        frame("final")
        return {
          gesture: trace.gesture,
          frames: trace.frames,
          wheels: trace.wheels,
          commands: trace.commands,
        }
      },
    })
    ;(window as unknown as { uiWheelProbe: WheelReadingProbe }).uiWheelProbe =
      probe
    frame("initial")
    raf = requestAnimationFrame(sample)
  })
}

test("saved history never flashes empty-conversation guidance during initial load or reload", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      { id: "saved-user", role: "user", content: "My existing proposal" },
      { id: "saved-answer", role: "assistant", content: "Existing advice" },
    ],
    historyHold: true,
  })
  try {
    await props(page, { arxivIntake: true })
    await expect(
      page.getByText("Loading conversation…", { exact: true }),
    ).toBeVisible()
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    await input.fill("Keep my unsent follow-up")
    holdHistory = false
    release()
    await expect(
      page.getByText("Existing advice", { exact: true }),
    ).toBeVisible()
    await expect(input).toHaveValue("Keep my unsent follow-up")

    await page.addInitScript(() => {
      const mountedGuidance: string[] = []
      Object.assign(window, { mountedGuidance })
      new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.addedNodes)
            if (node instanceof Element) {
              if (node.matches(".agent-welcome, .agent-arxiv"))
                mountedGuidance.push(node.className)
              for (const element of node.querySelectorAll(
                ".agent-welcome, .agent-arxiv",
              ))
                mountedGuidance.push(element.className)
            }
      }).observe(document, { subtree: true, childList: true })
    })
    holdHistory = true
    await page.reload()
    await expect(
      page.getByText("Loading conversation…", { exact: true }),
    ).toBeVisible()
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    holdHistory = false
    release()
    await expect(
      page.getByText("Existing advice", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep my unsent follow-up")
    assert.deepEqual(await page.evaluate("window.mountedGuidance"), [])
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  } finally {
    holdHistory = false
    release()
    await context.close()
  }
})

test("a genuinely empty conversation offers guidance only after history has loaded", async () => {
  const { page, context, input, errors } = await setup({
    historyHold: true,
    modelReady: false,
  })
  try {
    await props(page, { arxivIntake: true })
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    await input.fill("Unsent research idea")
    holdHistory = false
    release()
    await expect(page.locator(".agent-welcome")).toBeVisible()
    await expect(page.locator(".agent-arxiv")).toBeVisible()
    await expect(input).toHaveValue("Unsent research idea")
    active = { turn_id: "other-browser-turn", state: "accepted" }
    emit({ type: "turn_started", turn_id: active.turn_id, state: "accepted" })
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  } finally {
    holdHistory = false
    release()
    await context.close()
  }
})

test("a failed history read cannot show first-use guidance or report an empty conversation", async () => {
  const { page, context, input, errors } = await setup({ historyFailure: true })
  try {
    await props(page, { arxivIntake: true })
    await expect(page.locator(".agent-history-error")).toBeVisible()
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    assert.deepEqual(await page.evaluate("window.uiEvidence.conversations"), [])
    await input.fill("Retain while retrying history")
    failLatestHistory = false
    await page
      .locator(".agent-history-error")
      .getByRole("button", { name: "Retry", exact: true })
      .click()
    await expect(page.locator(".agent-welcome")).toBeVisible()
    await expect(input).toHaveValue("Retain while retrying history")
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("a history revision waits for its authoritative replacement without flashing guidance", async () => {
  const { page, context, errors } = await setup({
    rows: [
      {
        id: "original",
        role: "user",
        content: "Original research conversation",
      },
    ],
  })
  try {
    await expect(
      page.getByText("Original research conversation", { exact: true }),
    ).toBeVisible()
    const priorReads = historyRequests.length
    holdHistory = true
    historyRevision = 1
    emit({ type: "history_reset", history_revision: historyRevision })
    await expect.poll(() => historyRequests.length).toBeGreaterThan(priorReads)
    for (const stream of streams) stream.write("event: connected\ndata: {}\n\n")
    await expect(
      page.getByText("Loading conversation…", { exact: true }),
    ).toBeVisible()
    await expect(page.locator(".agent-welcome, .agent-arxiv")).toHaveCount(0)
    assert.equal(
      await page.evaluate(
        "window.uiEvidence.conversations.some(item => item.hasMessages === false)",
      ),
      false,
    )
    messages = [
      {
        id: "replacement",
        role: "user",
        content: "Replacement research conversation",
      },
    ]
    holdHistory = false
    release()
    await expect(
      page.getByText("Replacement research conversation", { exact: true }),
    ).toBeVisible()
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  } finally {
    holdHistory = false
    release()
    await context.close()
  }
})

test("Stop while configuration is pending skips HTTP send and preserves newer typing", async () => {
  const { page, context, input, errors } = await setup()
  try {
    await input.fill("Original question")
    holdConfig = true
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await expect(input).toHaveValue("")
    await expect(page.locator("[data-agent-pending-turn]")).toHaveCount(1)
    await expect(page.locator("[data-agent-pending-turn]")).toHaveAttribute(
      "data-agent-send-state",
      "preparing",
    )
    await expect(page.locator("[data-agent-pending-turn]")).toContainText(
      "Original question",
    )
    await expect
      .poll(() => releases.length, {
        message: `configuration gate, calls=${configCount}`,
      })
      .toBeGreaterThan(0)
    await input.fill("Newer draft during setup")
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect(input).toHaveValue("Newer draft during setup")
    await expect(page.locator("[data-agent-pending-turn]")).toHaveCount(0)
    holdConfig = false
    release()
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeEnabled()
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("Stop during HTTP acceptance cancels exactly its UUID and only confirmed withdrawal restores text", async () => {
  const { page, context, input } = await setup()
  try {
    holdSend = true
    await input.fill("Cancel this accepted request")
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect.poll(() => sends.length).toBe(1)
    await expect(input).toHaveValue("")
    await expect(page.locator("[data-agent-pending-turn]")).toHaveAttribute(
      "data-agent-pending-turn",
      String(sends[0].turn_id),
    )
    await expect(page.locator("[data-agent-pending-turn]")).toHaveAttribute(
      "data-agent-send-state",
      "sending",
    )
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    assert.equal(cancels.length, 0)
    holdSend = false
    release()
    await expect.poll(() => cancels.length).toBe(1)
    assert.equal(cancels[0], sends[0].turn_id)
    await expect(input).toHaveValue("")
    await expect(page.locator("[data-agent-pending-turn]")).toHaveCount(0)
    await expect(
      page.locator(`[data-message-id='${sends[0].turn_id}']`),
    ).toHaveCount(1)
    finish(true)
    await expect(input).toHaveValue("Cancel this accepted request")
    await expect(
      page.locator(`[data-message-id='${sends[0].turn_id}']`),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeEnabled()
    assert.equal(sends.length, 1)
  } finally {
    await context.close()
  }
})

test("late own withdrawal cannot overwrite typing or another tab's text", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Original turn")
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect(input).toHaveValue("")
    await input.fill("Newer draft")
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect.poll(() => cancels.length).toBe(1)
    finish(true)
    await expect(input).toHaveValue("Newer draft")
    await input.fill("")
    const foreign = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    active = { turn_id: foreign, state: "running" }
    messages = [
      {
        id: foreign,
        role: "user",
        content: "Other tab's request",
        turn_id: foreign,
      },
    ]
    emit({ type: "message", message: messages[0] })
    emit({ type: "turn_started", state: "running" })
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    finish(true)
    await expect(input).toHaveValue("")
  } finally {
    await context.close()
  }
})

test("pending requests acknowledge only HTTP acceptance and configuration stop does not resend", async () => {
  const { page, context, input } = await setup()
  try {
    holdConfig = true
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    await props(page, { pendingRequest: { id, prompt: "Queued brief" } })
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await expect
      .poll(() => releases.length, {
        message: `configuration gate, calls=${configCount}`,
      })
      .toBeGreaterThan(0)
    assert.equal(await page.evaluate("window.uiEvidence.accepted.length"), 0)
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    holdConfig = false
    release()
    await expect(input).toHaveValue("Queued brief")
    await props(page, { profileKey: "profile-b" })
    await expect.poll(() => configCount).toBeGreaterThan(1)
    assert.equal(sends.length, 0)
    assert.equal(await page.evaluate("window.uiEvidence.accepted.length"), 0)
  } finally {
    await context.close()
  }
})

test("legacy draft restores once, while own typing and intentionally cleared native drafts win", async () => {
  const first = await setup({ legacy: "Recovered unsent brief" })
  try {
    await expect(first.input).toHaveValue("Recovered unsent brief")
    assert.equal(sends.length, 0)
    await first.input.fill("")
    await first.page.reload()
    await expect(
      first.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("")
  } finally {
    await first.context.close()
  }
  const second = await setup({ legacy: "Old draft", historyHold: true })
  try {
    await second.input.fill("New typed draft before history arrives")
    holdHistory = false
    release()
    await expect(second.input).toHaveValue(
      "New typed draft before history arrives",
    )
    await expect(
      second.page.getByText("Loading conversation…", { exact: true }),
    ).toHaveCount(0)
    assert.equal(sends.length, 0)
  } finally {
    await second.context.close()
  }
})

test("a saved edit cannot import a legacy server draft into the independent ordinary composer", async () => {
  const text = "A saved historical edit with a matching legacy server draft"
  const { page, context, input, errors } = await setup({
    legacy: text,
    rows: [
      {
        id: "legacy-coexist-user",
        role: "user",
        content: "The original historical request",
      },
      {
        id: "legacy-coexist-answer",
        role: "assistant",
        content: "The original response",
      },
    ],
  })
  try {
    await page.evaluate(
      ({ workspace, session, value }) => {
        const base = `llm4ad:agent-draft:${workspace}:${session}`
        const tab = sessionStorage.getItem("llm4ad:agent-draft-tab")!
        for (const [key, draft] of [
          [base, { text: "", stamp: "initial" }],
          [
            `${base}:edit`,
            {
              text: value,
              stamp: "saved-edit-lane",
              replaceMessageId: "legacy-coexist-user",
              expectedHistoryRevision: 0,
            },
          ],
        ] as const) {
          const raw = JSON.stringify(draft)
          sessionStorage.setItem(key, raw)
          localStorage.setItem(`${key}:tab:${tab}`, raw)
        }
      },
      { workspace: workspaceId, session: sessionId, value: text },
    )
    await page.reload()
    await expect(
      page.getByRole("textbox", {
        name: "Edit historical message",
        exact: true,
      }),
    ).toHaveValue(text)
    await expect(input).toHaveValue("")
    await page.getByRole("button", { name: "Cancel edit", exact: true }).click()
    await expect(
      page.getByRole("textbox", {
        name: "Edit historical message",
        exact: true,
      }),
    ).toHaveCount(0)
    await expect(input).toHaveValue("")
    await page.reload()
    await expect(
      page.getByRole("textbox", {
        name: "Edit historical message",
        exact: true,
      }),
    ).toHaveCount(0)
    await expect(input).toHaveValue("")
    assert.equal(legacyDraft, text)
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("historical editing has local Save and Cancel while preserving the independent ordinary draft", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "inline-edit-user",
        role: "user",
        content: "Original historical question",
      },
      {
        id: "inline-edit-answer",
        role: "assistant",
        content: "Original historical response",
      },
    ],
  })
  const ordinaryText = "An independent unsent ordinary draft"
  try {
    await input.fill(ordinaryText)
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    const row = page.locator("[data-message-id='inline-edit-user']")
    const save = row.getByRole("button", {
      name: "Save and resend",
      exact: true,
    })
    const cancel = row.getByRole("button", { name: "Cancel edit", exact: true })
    console.info(
      "Inline edit baseline",
      await page.evaluate(() => ({
        textareas: Array.from(
          document.querySelectorAll<HTMLTextAreaElement>("textarea"),
        ).map((element) => ({
          labels: Array.from(element.labels ?? []).map(
            (label) => label.textContent,
          ),
          value: element.value,
          inFooter: Boolean(element.closest(".agent-composer")),
          inHistoricalRow: Boolean(
            element.closest("[data-message-id='inline-edit-user']"),
          ),
        })),
        inlineForms: document.querySelectorAll(
          "[data-message-id='inline-edit-user'] form",
        ).length,
        inlineSave: Array.from(
          document.querySelectorAll(
            "[data-message-id='inline-edit-user'] button",
          ),
        ).some((element) => element.textContent?.includes("Save and resend")),
      })),
    )
    await expect(save).toBeVisible()
    await expect(cancel).toBeVisible()
    const editor = row.getByRole("textbox", {
      name: "Edit historical message",
      exact: true,
    })
    const ordinary = page.getByRole("textbox", { name: "Message", exact: true })
    await expect(editor).toHaveValue("Original historical question")
    await expect(ordinary).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    assert.equal(
      await editor.evaluate((element) => Boolean(element.closest("form"))),
      true,
    )
    await expect(
      row.locator(".agent-composer-panel button[type='submit']"),
    ).toHaveCount(0)
    await editor.fill("A separate historical edit draft")
    await expect(ordinary).toHaveValue(ordinaryText)
    await page.screenshot({
      path: "/tmp/llm4ad-inline-edit-desktop.png",
      fullPage: false,
    })
    await cancel.click()
    await expect(
      row.getByText("Original historical question", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("textbox", {
        name: "Edit historical message",
        exact: true,
      }),
    ).toHaveCount(0)
    await expect(ordinary).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeEnabled()
    assert.equal(sends.length, 0)
    await page.reload()
    await expect(ordinary).toHaveValue(ordinaryText)
    await expect(
      row.getByText("Original historical question", { exact: true }),
    ).toBeVisible()
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("message bubbles and actions meet the content-column edges on desktop and narrow mobile", async () => {
  const { page, context, errors } = await setup({
    rows: [
      { id: "aligned-user", role: "user", content: "A short user message" },
      {
        id: "aligned-assistant",
        role: "assistant",
        content: "A short assistant response",
      },
    ],
  })
  const measurements: {
    width: number
    columnLeft: number
    columnRight: number
    userRight: number
    actionsRight: number
    assistantLeft: number
  }[] = []
  try {
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: width === 1280 ? 720 : 800 })
      await expect(
        page.locator("[data-message-id='aligned-user'] [data-slot='bubble']"),
      ).toBeVisible()
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      measurements.push(
        await page.evaluate((viewportWidth) => {
          const column = document.querySelector<HTMLElement>(
            ".agent-history-content",
          )!
          const style = getComputedStyle(column)
          const bounds = column.getBoundingClientRect()
          const user = document
            .querySelector(
              "[data-message-id='aligned-user'] [data-slot='bubble']",
            )!
            .getBoundingClientRect()
          const actions = document
            .querySelector(
              "[data-message-id='aligned-user'] .agent-message-actions",
            )!
            .getBoundingClientRect()
          const assistant = document
            .querySelector(
              "[data-message-id='aligned-assistant'] [data-slot='bubble']",
            )!
            .getBoundingClientRect()
          return {
            width: viewportWidth,
            columnLeft: bounds.left + Number.parseFloat(style.paddingLeft),
            columnRight: bounds.right - Number.parseFloat(style.paddingRight),
            userRight: user.right,
            actionsRight: actions.right,
            assistantLeft: assistant.left,
          }
        }, width),
      )
      await page.screenshot({
        path: `/tmp/llm4ad-message-alignment-${width}.png`,
        fullPage: false,
      })
    }
    console.info("Message edge geometry", JSON.stringify(measurements))
    for (const value of measurements) {
      assert(
        Math.abs(value.columnRight - value.userRight) <= 2,
        `User bubble misses the ${value.width}px content edge: ${JSON.stringify(value)}`,
      )
      assert(
        Math.abs(value.columnRight - value.actionsRight) <= 2,
        `User actions miss the ${value.width}px content edge: ${JSON.stringify(value)}`,
      )
      assert(
        Math.abs(value.columnLeft - value.assistantLeft) <= 2,
        `Assistant bubble misses the ${value.width}px content edge: ${JSON.stringify(value)}`,
      )
    }
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("history remains visible without a model, IME Enter does not submit, and accepted edit rewinds", async () => {
  const { page, context, input } = await setup({
    rows: [
      { id: "old-user", role: "user", content: "Earlier question" },
      { id: "old-assistant", role: "assistant", content: "Saved answer" },
    ],
  })
  const ordinaryText = "An ordinary draft retained across historical Save"
  try {
    await input.fill(ordinaryText)
    await props(page, { modelReady: false })
    await expect(page.getByText("Saved answer", { exact: true })).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    await props(page, { modelReady: true })
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    const editor = page.getByRole("textbox", {
      name: "Edit historical message",
      exact: true,
    })
    const save = page.getByRole("button", {
      name: "Save and resend",
      exact: true,
    })
    await expect(editor).toHaveValue("Earlier question")
    await expect(input).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveCount(1)
    await expect(editor).toHaveCount(1)
    assert.equal(
      await editor.evaluate((element) =>
        Boolean(element.closest("[data-message-id='old-user']")),
      ),
      true,
    )
    assert.equal(
      await editor.evaluate((element) =>
        Boolean(
          (element as HTMLTextAreaElement).form?.matches(
            "[data-agent-inline-editor]",
          ),
        ),
      ),
      true,
    )
    assert.equal(
      await save.evaluate((element) =>
        Boolean(
          (element as HTMLButtonElement).form?.matches(
            "[data-agent-inline-editor]",
          ),
        ),
      ),
      true,
    )
    assert.equal(
      await input.evaluate((element) =>
        Boolean(
          (element as HTMLTextAreaElement).form?.matches(".agent-composer"),
        ),
      ),
      true,
    )
    await expect(
      page.locator("[data-agent-inline-editor] .agent-composer-panel button"),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    await editor.fill("Revised question")
    await editor.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
      isComposing: true,
      bubbles: true,
    })
    assert.equal(sends.length, 0)
    await save.click()
    await expect.poll(() => sends.length).toBe(1)
    assert.equal(sends[0].replace_message_id, "old-user")
    assert.equal(sends[0].expected_history_revision, 0)
    assert.equal(sends[0].text, "Revised question")
    await expect.poll(() => page.evaluate("window.uiEvidence.rewinds")).toBe(1)
    await expect(editor).toHaveCount(0)
    await expect(input).toHaveValue(ordinaryText)
    await page.reload()
    await expect(input).toHaveValue(ordinaryText)
    await expect(editor).toHaveCount(0)
    assert.equal(sends.length, 1)
  } finally {
    await context.close()
  }
})

test("a legacy edit draft requires explicit conversation confirmation before submitting its preserved text and target", async () => {
  const {
    page,
    context,
    input: ordinary,
    errors,
  } = await setup({
    rows: [
      {
        id: "legacy-edit-target",
        role: "user",
        content: "The original question before the saved edit",
      },
      {
        id: "legacy-edit-answer",
        role: "assistant",
        content: "The existing answer stays until the edit is accepted",
      },
    ],
  })
  const input = page.getByRole("textbox", {
    name: "Edit historical message",
    exact: true,
  })
  const text = "Preserve this legacy edit exactly"
  try {
    historyRevision = 7
    await page.evaluate(
      ({ workspace, session, value }) => {
        const key = `llm4ad:agent-draft:${workspace}:${session}`
        const tab = sessionStorage.getItem("llm4ad:agent-draft-tab")
        sessionStorage.removeItem(key)
        if (tab) localStorage.removeItem(`${key}:tab:${tab}`)
        localStorage.setItem(
          key,
          JSON.stringify({
            text: value,
            replaceMessageId: "legacy-edit-target",
            stamp: "legacy-edit-without-revision",
          }),
        )
      },
      { workspace: workspaceId, session: sessionId, value: text },
    )
    await page.reload()
    await expect(input).toHaveValue(text)
    await expect(
      page.getByText("The existing answer stays until the edit is accepted", {
        exact: true,
      }),
    ).toBeVisible()
    assert.equal(
      (await savedEditDraft(page)).replaceMessageId,
      "legacy-edit-target",
    )
    assert.equal(
      (await savedEditDraft(page)).expectedHistoryRevision,
      undefined,
    )
    const send = page.getByRole("button", {
      name: "Save and resend",
      exact: true,
    })
    await expect(send).toBeDisabled()
    await input.press("Enter")
    await expect(input).toHaveValue(text)
    assert.equal(sends.length, 0)
    assert.equal(active, null)
    assert.equal(outcomes.size, 0)
    await page
      .getByRole("button", {
        name: "Confirm current conversation",
        exact: true,
      })
      .click()
    await expect(input).toHaveValue(text)
    assert.equal(
      (await savedEditDraft(page)).replaceMessageId,
      "legacy-edit-target",
    )
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 7)
    await expect(send).toBeEnabled()
    await expect(ordinary).toHaveValue("")
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    assert.equal(sends.length, 0)
    const accepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/agent/turns") &&
        response.request().method() === "POST",
    )
    await send.click()
    assert.equal((await accepted).status(), 202)
    assert.equal(sends.length, 1)
    assert.equal(sends[0].text, text)
    assert.equal(sends[0].replace_message_id, "legacy-edit-target")
    assert.equal(sends[0].expected_history_revision, 7)
    await expect.poll(() => page.evaluate("window.uiEvidence.rewinds")).toBe(1)
    assert.equal(historyRevision, 8)
    assert.equal(messages.length, 1)
    assert.equal(messages[0].content, text)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("an edit keeps its captured revision and draft when another window rewrites history before Send", async () => {
  const {
    page,
    context,
    input: ordinary,
    errors,
  } = await setup({
    rows: [
      {
        id: "revision-user",
        role: "user",
        content: "Original research question",
      },
      {
        id: "revision-answer",
        role: "assistant",
        content: "Original saved response",
      },
    ],
  })
  const input = page.getByRole("textbox", {
    name: "Edit historical message",
    exact: true,
  })
  const ordinaryText = "An independent ordinary draft while editing history"
  try {
    await ordinary.fill(ordinaryText)
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    await input.fill("Preserve this revised question")
    const reads = historyRequests.length
    historyRevision = 1
    messages = [
      ...messages,
      {
        id: "remote-revision",
        role: "assistant",
        content: "A different window saved this revision",
      },
    ]
    emit({ type: "history_reset", history_revision: historyRevision })
    await expect.poll(() => historyRequests.length).toBeGreaterThan(reads)
    await expect(
      page.getByText("A different window saved this revision", { exact: true }),
    ).toBeVisible()
    await expect(input).toHaveValue("Preserve this revised question")
    assert.equal((await savedEditDraft(page)).replaceMessageId, "revision-user")
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 0)
    const authoritative = structuredClone(messages)
    const readsBeforeSend = historyRequests.length
    const response = page.waitForResponse(
      (value) =>
        new URL(value.url()).pathname.endsWith("/agent/turns") &&
        value.request().method() === "POST",
    )
    await page
      .getByRole("button", { name: "Save and resend", exact: true })
      .click()
    assert.equal((await response).status(), 409)
    assert.equal(sends.length, 1)
    assert.equal(sends[0].replace_message_id, "revision-user")
    assert.equal(sends[0].expected_history_revision, 0)
    assert.equal(historyRevision, 1)
    assert.deepEqual(messages, authoritative)
    assert.equal(active, null)
    assert.equal(outcomes.size, 0)
    await expect(
      page.getByText(
        "This conversation changed in another window. Your edit is preserved. Select the current message again before resending.",
        { exact: true },
      ),
    ).toBeVisible()
    await expect(input).toHaveValue("Preserve this revised question")
    assert.equal(historyRequests.length, readsBeforeSend + 1)
    assert.equal(await page.evaluate("window.uiEvidence.rewinds"), 0)
    assert.deepEqual(await page.evaluate("window.uiEvidence.accepted"), [])
    await page.reload()
    await expect(input).toHaveValue("Preserve this revised question")
    assert.equal((await savedEditDraft(page)).replaceMessageId, "revision-user")
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 0)
    await expect(
      page.getByText("Original saved response", { exact: true }),
    ).toBeVisible()
    assert.equal(sends.length, 1)
    assert.deepEqual(turnReads, [])
    await expect(ordinary).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("a history change during an in-flight edit rejects before branch mutation and retains the edit draft", async () => {
  const {
    page,
    context,
    input: ordinary,
    errors,
  } = await setup({
    rows: [
      { id: "inflight-user", role: "user", content: "Earlier question" },
      {
        id: "inflight-answer",
        role: "assistant",
        content: "Keep the original answer",
      },
    ],
  })
  const input = page.getByRole("textbox", {
    name: "Edit historical message",
    exact: true,
  })
  const ordinaryText = "An independent ordinary draft while editing history"
  try {
    await ordinary.fill(ordinaryText)
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    await input.fill("Unaccepted edit in flight")
    holdSend = true
    const response = page.waitForResponse(
      (value) =>
        new URL(value.url()).pathname.endsWith("/agent/turns") &&
        value.request().method() === "POST",
    )
    await page
      .getByRole("button", { name: "Save and resend", exact: true })
      .click()
    await expect.poll(() => sends.length).toBe(1)
    assert.equal(sends[0].expected_history_revision, 0)
    historyRevision = 1
    messages = [
      ...messages,
      {
        id: "newer-branch",
        role: "assistant",
        content: "New authoritative branch",
      },
    ]
    emit({ type: "history_reset", history_revision: historyRevision })
    const authoritative = structuredClone(messages)
    await expect(
      page.getByText("New authoritative branch", { exact: true }),
    ).toBeVisible()
    const readsBeforeRejection = historyRequests.length
    holdSend = false
    release()
    assert.equal((await response).status(), 409)
    await expect(input).toHaveValue("Unaccepted edit in flight")
    assert.equal((await savedEditDraft(page)).replaceMessageId, "inflight-user")
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 0)
    await expect(
      page.getByText("New authoritative branch", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText("Keep the original answer", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText(
        "This conversation changed in another window. Your edit is preserved. Select the current message again before resending.",
        { exact: true },
      ),
    ).toBeVisible()
    assert.deepEqual(messages, authoritative)
    assert.equal(historyRevision, 1)
    assert.equal(historyRequests.length, readsBeforeRejection + 1)
    assert.equal(active, null)
    assert.equal(outcomes.size, 0)
    assert.equal(await page.evaluate("window.uiEvidence.rewinds"), 0)
    assert.deepEqual(await page.evaluate("window.uiEvidence.accepted"), [])
    assert.equal(cancels.length, 0)
    await expect(ordinary).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    assert.deepEqual(errors, [])
  } finally {
    holdSend = false
    release()
    await context.close()
  }
})

test("an edit whose target disappears stays in transcript recovery until Cancel and a fresh target selection", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "removed-target",
        role: "user",
        content: "The earlier branch question",
      },
      {
        id: "removed-answer",
        role: "assistant",
        content: "The earlier branch answer",
      },
    ],
  })
  const editText = "Keep this edit even after a remote rewrite"
  const ordinaryText =
    "An ordinary draft kept separate from missing-target recovery"
  try {
    await input.fill(ordinaryText)
    await page
      .getByRole("button", { name: "Edit message", exact: true })
      .click()
    const editor = page.getByRole("textbox", {
      name: "Edit historical message",
      exact: true,
    })
    await editor.fill(editText)
    historyRevision = 1
    messages = [
      {
        id: "replacement-user",
        role: "user",
        content: "Another window rewrote the conversation",
      },
      {
        id: "replacement-answer",
        role: "assistant",
        content: "The current branch answer",
      },
    ]
    emit({ type: "history_reset", history_revision: historyRevision })
    await expect(
      page.getByText("The current branch answer", { exact: true }),
    ).toBeVisible()
    await expect(
      page.locator("[data-message-id='removed-target']"),
    ).toHaveCount(0)
    const recovery = page.locator("[data-agent-edit-recovery]")
    await expect(recovery).toBeVisible()
    await expect(recovery.locator(".agent-edit-recovery-text")).toHaveText(
      editText,
    )
    await expect(
      recovery.getByRole("button", { name: "Copy edit draft", exact: true }),
    ).toBeVisible()
    await expect(
      recovery.getByRole("button", { name: "Cancel edit", exact: true }),
    ).toBeVisible()
    await expect(editor).toHaveCount(0)
    await expect(input).toHaveValue(ordinaryText)
    await expect(
      page.getByRole("button", { name: "Send message", exact: true }),
    ).toBeDisabled()
    await expect(
      page.getByRole("button", { name: "Save and resend", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", {
        name: "Confirm current conversation",
        exact: true,
      }),
    ).toHaveCount(0)
    const otherEdit = page
      .locator("[data-message-id='replacement-user']")
      .getByRole("button", { name: "Edit message", exact: true })
    await expect(otherEdit).toBeDisabled()
    assert.equal(
      (await savedEditDraft(page)).replaceMessageId,
      "removed-target",
    )
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 0)
    const current = structuredClone(messages)
    assert.equal(sends.length, 0)
    await page.reload()
    await expect(recovery.locator(".agent-edit-recovery-text")).toHaveText(
      editText,
    )
    await expect(input).toHaveValue(ordinaryText)
    await expect(otherEdit).toBeDisabled()
    assert.equal(
      (await savedEditDraft(page)).replaceMessageId,
      "removed-target",
    )
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 0)
    assert.deepEqual(messages, current)
    assert.deepEqual(turnReads, [])
    assert.equal(await page.evaluate("window.uiEvidence.rewinds"), 0)
    assert.equal(sends.length, 0)
    await recovery
      .getByRole("button", { name: "Cancel edit", exact: true })
      .click()
    await expect(recovery).toHaveCount(0)
    await expect(input).toHaveValue(ordinaryText)
    await expect(otherEdit).toBeEnabled()
    await otherEdit.click()
    await expect(editor).toHaveValue("Another window rewrote the conversation")
    assert.equal(
      (await savedEditDraft(page)).replaceMessageId,
      "replacement-user",
    )
    assert.equal((await savedEditDraft(page)).expectedHistoryRevision, 1)
    await expect(input).toHaveValue(ordinaryText)
    assert.equal(sends.length, 0)
    await editor.fill("A deliberately new edit of the replacement question")
    await page
      .getByRole("button", { name: "Save and resend", exact: true })
      .click()
    await expect.poll(() => sends.length).toBe(1)
    assert.equal(sends[0].replace_message_id, "replacement-user")
    assert.equal(sends[0].expected_history_revision, 1)
    assert.equal(
      sends[0].text,
      "A deliberately new edit of the replacement question",
    )
    await expect(input).toHaveValue(ordinaryText)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("two pages in one browser context keep independent drafts through reload and share one accepted turn", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "shared-history",
        role: "assistant",
        content: "Existing shared conversation",
      },
    ],
  })
  const observer = await context.newPage()
  observer.on("pageerror", (error) => errors.push(error.message))
  const otherInput = observer.getByRole("textbox", {
    name: "Message",
    exact: true,
  })
  try {
    await input.fill("Send this page's question")
    await observer.goto(`${origin}/native-ui?lang=en`)
    await expect.poll(() => streams.size).toBe(2)
    await expect(otherInput).toHaveValue("")
    await otherInput.fill("Keep the other page's unsent draft")
    assert.notEqual(
      await page.evaluate(() =>
        sessionStorage.getItem("llm4ad:agent-draft-tab"),
      ),
      await observer.evaluate(() =>
        sessionStorage.getItem("llm4ad:agent-draft-tab"),
      ),
    )
    await observer.reload()
    await expect(otherInput).toHaveValue("Keep the other page's unsent draft")
    await expect(input).toHaveValue("Send this page's question")
    await expect.poll(() => streams.size).toBe(2)
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveCount(1)
    await expect(
      observer.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveCount(1)
    await expect(
      page.locator(
        ".agent-composer-panel .agent-send, .agent-composer-panel .agent-stop",
      ),
    ).toHaveCount(1)
    holdSend = true
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect.poll(() => sends.length).toBe(1)
    const acceptedId = String(sends[0].turn_id)
    await expect(input).toHaveValue("")
    await expect(page.locator("[data-agent-pending-turn]")).toHaveAttribute(
      "data-agent-pending-turn",
      acceptedId,
    )
    await expect(page.locator("[data-agent-pending-turn]")).toHaveAttribute(
      "data-agent-send-state",
      "sending",
    )
    await expect(observer.locator("[data-agent-pending-turn]")).toHaveCount(0)
    await expect(
      observer.locator(`[data-message-id='${acceptedId}']`),
    ).toHaveCount(0)
    await expect(otherInput).toHaveValue("Keep the other page's unsent draft")
    holdSend = false
    release()
    for (const current of [page, observer]) {
      await expect(
        current.locator(`[data-message-id='${acceptedId}']`),
      ).toContainText("Send this page's question")
      await expect(
        current.getByRole("button", { name: "Stop response", exact: true }),
      ).toBeVisible()
      await expect(
        current.locator(
          ".agent-composer-panel .agent-send, .agent-composer-panel .agent-stop",
        ),
      ).toHaveCount(1)
    }
    await expect(input).toHaveValue("")
    await expect(otherInput).toHaveValue("Keep the other page's unsent draft")
    await input.fill("A newer draft in the sending page")
    await page.reload()
    await expect(input).toHaveValue("A newer draft in the sending page")
    await expect(otherInput).toHaveValue("Keep the other page's unsent draft")
    await observer.reload()
    await expect(otherInput).toHaveValue("Keep the other page's unsent draft")
    await expect(
      observer.locator(`[data-message-id='${acceptedId}']`),
    ).toContainText("Send this page's question")
    assert.equal(
      messages.filter((message) => message.id === acceptedId).length,
      1,
    )
    assert.equal(sends.length, 1)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    holdSend = false
    release()
    await context.close()
  }
})

for (const { lang, read, glob, count, failed } of [
  {
    lang: "en",
    read: "Read files",
    glob: "Find files",
    count: "3 tool calls",
    failed: "Failed",
  },
  {
    lang: "zh",
    read: "读取文件",
    glob: "查找文件",
    count: "3 次工具调用",
    failed: "失败",
  },
]) {
  test(
    "adjacent mixed tools join native call/result pairs once and retain localized failures in " +
      lang,
    async () => {
      const scope = { turn_id: "mixed-turn", parent_tool_use_id: null }
      const { page, context, errors } = await setup({
        lang,
        rows: [
          {
            id: "mixed-user",
            role: "user",
            content: "Inspect the evidence",
            turn_id: "mixed-turn",
          },
          {
            id: "mixed-read",
            tool_use_id: "mixed-read",
            role: "assistant",
            kind: "tool",
            tool_name: "Read",
            input: { file_path: "methods.md" },
            content: "First complete read result",
            status: "completed",
            ...scope,
          },
          {
            id: "mixed-glob",
            tool_use_id: "mixed-glob",
            role: "assistant",
            kind: "tool",
            tool_name: "Glob",
            input: { pattern: "sections/*" },
            content: "The requested folder was unavailable",
            status: "failed",
            ...scope,
          },
          {
            id: "native-use:0",
            native_message_id: "native-use",
            tool_use_id: "legacy-read",
            role: "assistant",
            kind: "tool_use",
            tool_name: "Read",
            input: { file_path: "legacy.md" },
            content: "",
            ...scope,
          },
          {
            id: "native-result:0",
            native_message_id: "native-result",
            tool_use_id: "legacy-read",
            role: "tool",
            kind: "tool_result",
            content: "Complete original native result",
            status: "completed",
            ...scope,
          },
          {
            id: "mixed-boundary",
            role: "assistant",
            content: "A real answer separates activity groups",
            turn_id: "mixed-turn",
          },
          {
            id: "after-boundary",
            tool_use_id: "after-boundary",
            role: "assistant",
            kind: "tool",
            tool_name: "Read",
            content: "A separate tool after the answer",
            status: "completed",
            ...scope,
          },
        ],
      })
      try {
        const group = page.locator("[data-agent-run]")
        await expect(group).toHaveCount(1)
        const single = page.locator(
          "[data-agent-call][data-tool-call-id='after-boundary']",
        )
        await expect(single).toHaveCount(1)
        await expect(
          single.locator("[data-agent-call-trigger]"),
        ).toHaveAttribute("aria-expanded", "false")
        const disclosure = group.locator("[data-agent-run-trigger]")
        await expect(disclosure).toHaveAttribute("aria-expanded", "false")
        await expect(disclosure).toContainText(count)
        await expect(disclosure).toContainText(failed)
        await expect(
          page.getByText("Complete original native result", { exact: true }),
        ).toHaveCount(0)
        await disclosure.click()
        const calls = group.locator("[data-agent-call][data-tool-call-id]")
        await expect(calls).toHaveCount(3)
        assert.deepEqual(
          await calls.evaluateAll((elements) =>
            elements.map((element) =>
              element.getAttribute("data-tool-call-id"),
            ),
          ),
          ["mixed-read", "mixed-glob", "legacy-read"],
        )
        await expect(
          group.locator("[data-tool-call-id='mixed-read']"),
        ).toContainText(read)
        await expect(
          group.locator("[data-tool-call-id='mixed-glob']"),
        ).toContainText(glob)
        await expect(
          group.locator("[data-tool-call-id='mixed-glob']"),
        ).toContainText(failed)
        await expect(
          group.locator("[data-tool-call-id='legacy-read']"),
        ).toContainText(read)
        await expect(group.locator("[data-agent-call-content]")).toHaveCount(0)
        assert.deepEqual(
          await group
            .locator("[data-agent-call-trigger]")
            .evaluateAll((elements) =>
              elements.map((element) => element.getAttribute("aria-expanded")),
            ),
          ["false", "false", "false"],
        )
        await openToolDetails(page, "mixed-read")
        await openToolDetails(page, "mixed-glob")
        await expect(
          page.getByText("The requested folder was unavailable", {
            exact: true,
          }),
        ).toBeHidden()
        await group.locator("[data-tool-call-id='mixed-glob'] summary").click()
        await openToolDetails(page, "legacy-read")
        await expect(
          page.getByText("Complete original native result", { exact: true }),
        ).toBeVisible()
        await expect(
          page.getByText("The requested folder was unavailable", {
            exact: true,
          }),
        ).toBeVisible()
        messages = messages.map((message) =>
          message.id === "mixed-read"
            ? { ...message, content: "Updated first call result" }
            : message,
        )
        emit({
          type: "tool_end",
          tool_use_id: "mixed-read",
          tool_name: "Read",
          status: "completed",
          content: "Updated first call result",
          ...scope,
        })
        await expect(
          group.getByText("Updated first call result", { exact: true }),
        ).toBeVisible()
        await expect(disclosure).toContainText(count)
        assert.deepEqual(
          await calls.evaluateAll((elements) =>
            elements.map((element) =>
              element.getAttribute("data-tool-call-id"),
            ),
          ),
          ["mixed-read", "mixed-glob", "legacy-read"],
        )
        await disclosure.click()
        await expect(
          page.getByText("Complete original native result", { exact: true }),
        ).toHaveCount(0)
        assert.equal(sends.length, 0)
        assert.deepEqual(errors, [])
      } finally {
        await context.close()
      }
    },
  )
}

test("anonymized real-demo tools form continuous visual runs with 112 independently closed call details", async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL("./fixtures/agent-trace-demo.json", import.meta.url),
      "utf8",
    ),
  ) as { messages: Row[] }
  const tools = fixture.messages.filter(
    (row) =>
      ["tool", "tool_use", "tool_result"].includes(row.kind ?? "") ||
      row.role === "tool",
  )
  assert.equal(fixture.messages.length, 133)
  assert.equal(tools.length, 112)
  const expectedIds = tools.map((row) => String(row.tool_use_id ?? row.id))
  assert.equal(new Set(expectedIds).size, 112)
  assert.equal(tools.filter((row) => !("parent_tool_use_id" in row)).length, 15)
  const { page, context, errors } = await setup({
    rows: structuredClone(fixture.messages),
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const largestRun = page.locator("[data-agent-run][data-call-count='97']")
    await expect(largestRun).toHaveCount(1)
    await expect(largestRun.locator("[data-agent-run-trigger]")).toContainText(
      "97 tool calls",
    )
    await expect(
      largestRun.locator("[data-agent-run-trigger]"),
    ).toHaveAttribute("aria-expanded", "false")
    await history.focus()
    await history.press("Home")
    const seen = new Map<string, { failed: boolean }>()
    const runs = new Map<string, number>()
    for (let step = 0; step < 32 && seen.size < 112; step++) {
      const mountedRuns = await page
        .locator("[data-agent-run]")
        .evaluateAll((elements) =>
          elements.map((element) => ({
            rowId:
              element.closest<HTMLElement>("[data-agent-row]")!.dataset
                .agentRow!,
            count: Number(element.getAttribute("data-call-count")),
          })),
        )
      for (const run of mountedRuns) {
        const root = page.locator(
          `[data-agent-row='${run.rowId}'] [data-agent-run]`,
        )
        if (!(await root.count())) continue
        const trigger = root.locator("[data-agent-run-trigger]")
        if (!runs.has(run.rowId))
          await expect(trigger).toHaveAttribute("aria-expanded", "false")
        runs.set(run.rowId, run.count)
        await openDisclosure(trigger)
      }
      const calls = page.locator("[data-agent-call][data-tool-call-id]")
      const visible = await calls.evaluateAll((elements) =>
        elements.map((element) => ({
          id: element.getAttribute("data-tool-call-id")!,
          expanded: element
            .querySelector("[data-agent-call-trigger]")
            ?.getAttribute("aria-expanded"),
          failed: Boolean(element.querySelector("[data-state='failed']")),
        })),
      )
      assert.equal(
        new Set(visible.map((call) => call.id)).size,
        visible.length,
        "Each native call has one DOM identity",
      )
      for (const call of visible) {
        assert(expectedIds.includes(call.id))
        assert.equal(
          call.expanded,
          "false",
          "Opening an outer run must not open any call details",
        )
        seen.set(call.id, { failed: call.failed })
      }
      await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
      await expect(
        page.locator("[data-agent-call] .agent-activity-entry"),
      ).toHaveCount(0)
      if (seen.size === 112) break
      const bounds = (await history.boundingBox())!
      await page.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2)
      await page.mouse.wheel(0, Math.round(bounds.height * 0.75))
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
    }
    assert.deepEqual([...seen.keys()].sort(), [...expectedIds].sort())
    assert.equal([...seen.values()].filter((call) => call.failed).length, 17)
    assert.deepEqual(
      [...runs.values()].sort((left, right) => left - right),
      [4, 4, 5, 97],
    )
    await history.focus()
    await history.press("End")
    const lastRun = page.locator("[data-agent-run][data-call-count='97']")
    await openDisclosure(lastRun.locator("[data-agent-run-trigger]"))
    await expect(lastRun.locator("[data-agent-call]")).toHaveCount(97)
    await lastRun.locator("[data-agent-run-trigger]").scrollIntoViewIfNeeded()
    await page.screenshot({
      path: "/tmp/llm4ad-real-demo-run-97-collapsed-calls.png",
      fullPage: false,
    })
    const call = lastRun.locator("[data-agent-call]").first()
    await call.locator("[data-agent-call-trigger]").click()
    await expect(call.locator("[data-agent-call-content]")).toBeVisible()
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(1)
    const openedId = await call.getAttribute("data-tool-call-id")
    const original = tools.find(
      (row) => String(row.tool_use_id ?? row.id) === openedId,
    )!
    await expect(call.getByText("Output", { exact: true })).toBeVisible()
    await expect(call.locator("pre").last()).toHaveText(
      String(original.content),
    )
    await call.locator("[data-agent-call-trigger]").scrollIntoViewIfNeeded()
    await page.screenshot({
      path: "/tmp/llm4ad-real-demo-one-call-expanded.png",
      fullPage: false,
    })
    await call.locator("[data-agent-call-trigger]").click()
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("SSE reasoning streams visibly, completes before its turn, and retains manual disclosure choices", async () => {
  const turnId = "reasoning-lifecycle-turn"
  const scope = { turn_id: turnId, parent_tool_use_id: null }
  const { page, context, errors } = await setup({
    activity: { turn_id: turnId, state: "running" },
    rows: [
      {
        id: "reasoning-lifecycle-user",
        ordinal: 1,
        role: "user",
        content: "Explain the measurements as they arrive",
        turn_id: turnId,
      },
    ],
  })
  try {
    const row: Row = {
      id: "sse-reasoning",
      ordinal: 2,
      role: "assistant",
      kind: "thinking",
      content: "First native reasoning fragment.",
      status: "running",
      ...scope,
    }
    messages.push(row)
    emit({
      type: "thinking_delta",
      message_id: row.id,
      ordinal: 2,
      text: row.content,
      status: "running",
      ...scope,
    })
    const reasoning = page.locator(".agent-activity[data-kind='thinking']")
    const trigger = reasoning.locator("button[data-agent-disclosure]")
    const prose = reasoning.locator(".agent-activity-body .agent-markdown")
    await expect(reasoning).toHaveCount(1)
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(trigger).toContainText("Thinking")
    await expect(prose).toBeVisible()
    await expect(prose).toHaveText(String(row.content))
    const second = " The second fragment is visible before completion."
    row.content = String(row.content) + second
    emit({
      type: "thinking_delta",
      message_id: row.id,
      ordinal: 2,
      text: second,
      status: "running",
      ...scope,
    })
    await expect(prose).toHaveText(String(row.content))
    row.status = "completed"
    emit({ type: "message", message: row, ordinal: 2, ...scope })
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toContainText("Thought")
    await expect(reasoning.locator(".agent-activity-body")).toHaveCount(0)
    assert.equal(active?.state, "running")
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    row.content = `${String(row.content)} Completed metadata retained.`
    emit({ type: "message", message: row, ordinal: 2, ...scope })
    await expect(prose).toHaveText(String(row.content))
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await trigger.click()
    row.content = `${String(row.content)} Final metadata retained.`
    emit({ type: "message", message: row, ordinal: 2, ...scope })
    const answer: Row = {
      id: "reasoning-lifecycle-answer",
      ordinal: 3,
      role: "assistant",
      content: "The completed reasoning remains available for review.",
      ...scope,
    }
    messages.push(answer)
    emit({ type: "message", message: answer, ordinal: 3, ...scope })
    await expect(
      page.getByText(String(answer.content), { exact: true }),
    ).toBeVisible()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(reasoning.locator(".agent-activity-body")).toHaveCount(0)
    await page.reload()
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toContainText("Thought")
    await expect(reasoning.locator(".agent-activity-body")).toHaveCount(0)
    assert.equal(active?.state, "running")
    assert.equal(
      messages.find((message) => message.id === row.id)?.content,
      row.content,
    )
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("SSE mixed tools aggregate unique calls while running and collapse when the last call completes", async () => {
  const turnId = "tools-lifecycle-turn"
  const scope = { turn_id: turnId, parent_tool_use_id: null }
  const { page, context, errors } = await setup({
    activity: { turn_id: turnId, state: "running" },
    rows: [
      {
        id: "tools-lifecycle-user",
        ordinal: 1,
        role: "user",
        content: "Read the references and find the related sections",
        turn_id: turnId,
      },
    ],
  })
  try {
    const read: Row = {
      id: "sse-tool-read",
      ordinal: 2,
      tool_use_id: "sse-tool-read",
      role: "assistant",
      kind: "tool",
      tool_name: "Read",
      input: { file_path: "references.md" },
      content: "",
      status: "running",
      ...scope,
    }
    messages.push(read)
    emit({ type: "tool_start", ...read })
    const readCall = page.locator(
      "[data-agent-call][data-tool-call-id='sse-tool-read']",
    )
    await expect(readCall).toHaveCount(1)
    await expect(readCall.locator("[data-agent-call-trigger]")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await expect(readCall).toContainText("Read files")
    await expect(page.locator("[data-agent-run]")).toHaveCount(0)
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
    const glob: Row = {
      id: "sse-tool-glob",
      ordinal: 3,
      tool_use_id: "sse-tool-glob",
      role: "assistant",
      kind: "tool",
      tool_name: "Glob",
      input: { pattern: "sections/*" },
      content: "",
      status: "running",
      ...scope,
    }
    messages.push(glob)
    emit({ type: "tool_start", ...glob })
    const group = page.locator("[data-agent-run]")
    const trigger = group.locator("[data-agent-run-trigger]")
    await expect(group).toHaveCount(1)
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(trigger).toContainText("2 tool calls")
    const calls = group.locator("[data-agent-call][data-tool-call-id]")
    await expect(calls).toHaveCount(2)
    assert.deepEqual(
      await calls.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-tool-call-id")),
      ),
      [read.id, glob.id],
    )
    assert.deepEqual(
      await group
        .locator("[data-agent-call-trigger]")
        .evaluateAll((elements) =>
          elements.map((element) => element.getAttribute("aria-expanded")),
        ),
      ["false", "false"],
    )
    await expect(group.locator("[data-agent-call-content]")).toHaveCount(0)
    read.content = "Complete original reference contents"
    read.status = "completed"
    emit({ type: "tool_end", ...read })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await openToolDetails(page, "sse-tool-read")
    await expect(readCall).toContainText(String(read.content))
    emit({ type: "tool_start", ...read, status: "running" })
    await expect(calls).toHaveCount(2)
    await expect(trigger).toContainText("2 tool calls")
    await expect(readCall.locator("[data-state='completed']")).toBeVisible()
    await expect(
      group.locator(
        "[data-tool-call-id='sse-tool-glob'] [data-state='running']",
      ),
    ).toBeVisible()
    // Leave protected reading before checking the automatic completion default.
    await page
      .getByRole("log", { name: "Conversation history", exact: true })
      .press("End")
    glob.content = "sections/methods.md\nsections/results.md"
    glob.status = "completed"
    emit({ type: "tool_end", ...glob })
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toContainText("2 tool calls")
    await expect(trigger).toContainText("Completed")
    await expect(group.locator("[data-agent-call-content]")).toHaveCount(0)
    assert.equal(active?.state, "running")
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await openDisclosure(trigger)
    await expect(calls).toHaveCount(2)
    await expect(
      readCall.getByText(String(read.content), { exact: true }),
    ).toBeVisible()
    const globCall = group.locator(
      "[data-agent-call][data-tool-call-id='sse-tool-glob']",
    )
    await expect(globCall.locator("[data-agent-call-trigger]")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await openToolDetails(page, "sse-tool-glob")
    await expect(globCall).toContainText(String(glob.content))
    assert.deepEqual(
      await calls.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-tool-call-id")),
      ),
      [read.id, glob.id],
    )
    await page.reload()
    await expect(group).toHaveCount(1)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toContainText("2 tool calls")
    await expect(group.locator("[data-agent-call-content]")).toHaveCount(0)
    assert.equal(active?.state, "running")
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("verified subagents stay distinct from background and unknown tasks when the launch tool completes", async () => {
  const turnId = "task-scope-turn"
  const rootScope = { turn_id: turnId, parent_tool_use_id: null }
  const { page, context, errors } = await setup({
    activity: { turn_id: turnId, state: "running" },
    rows: [
      {
        id: "task-scope-user",
        role: "user",
        content: "Delegate a scoped check",
        turn_id: turnId,
      },
      {
        id: "agent-launch",
        tool_use_id: "agent-launch",
        role: "assistant",
        kind: "tool",
        tool_name: "Agent",
        input: {
          description: "Check experiment methods",
          subagent_type: "analysis",
        },
        status: "completed",
        ...rootScope,
      },
      {
        id: "agent:verified",
        role: "assistant",
        kind: "agent",
        task_id: "verified",
        task_type: "local_agent",
        tool_use_id: "agent-launch",
        content: "Check experiment methods",
        status: "running",
        turn_id: turnId,
      },
      {
        id: "agent-child-read",
        tool_use_id: "agent-child-read",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        input: { file_path: "methods.md" },
        content: "Verified child evidence",
        status: "completed",
        parent_tool_use_id: "agent-launch",
        turn_id: turnId,
      },
      {
        id: "background-launch",
        tool_use_id: "background-launch",
        role: "assistant",
        kind: "tool",
        tool_name: "Bash",
        input: { command: "check-results", run_in_background: true },
        status: "completed",
        ...rootScope,
      },
      {
        id: "agent:background",
        role: "assistant",
        kind: "agent",
        task_id: "background",
        task_type: "local_bash",
        tool_use_id: "background-launch",
        content: "Check saved results",
        status: "running",
        turn_id: turnId,
      },
      {
        id: "agent:legacy-task",
        role: "assistant",
        kind: "agent",
        task_id: "legacy-task",
        content: "Agent: legacy worker with unverified attribution",
        status: "completed",
        turn_id: turnId,
      },
      {
        id: "task-parent-answer",
        role: "assistant",
        content: "The parent conversation remains active",
        turn_id: turnId,
      },
    ],
  })
  try {
    const agent = page.locator(".agent-activity[data-task-id='verified']")
    const background = page.locator(
      ".agent-activity[data-task-id='background']",
    )
    const unknown = page.locator(
      ".agent-subagent-card[data-task-id='legacy-task']",
    )
    const agentDisclosure = agent
      .locator("button[data-agent-disclosure]")
      .first()
    const backgroundDisclosure = background
      .locator("button[data-agent-disclosure]")
      .first()
    const unknownHeading = unknown.locator(":scope > .agent-subagent-heading")
    await expect(agent).toHaveAttribute("data-task-type", "local_agent")
    await expect(agentDisclosure).toContainText("Subagent")
    await expect(agentDisclosure).toContainText("Running")
    await expect(background).toHaveAttribute("data-task-type", "local_bash")
    await expect(backgroundDisclosure).toContainText("Background task")
    await expect(backgroundDisclosure).toContainText("Running")
    await expect(unknownHeading).toBeVisible()
    await expect(unknownHeading).toContainText("Task")
    await expect(unknownHeading).toContainText("Completed")
    await expect(unknown.locator("[data-agent-task-brief]")).toHaveText(
      "Agent: legacy worker with unverified attribution",
    )
    await expect(unknownHeading).not.toContainText("Subagent")
    await expect(unknown.locator("[data-agent-disclosure]")).toHaveCount(0)
    await openDisclosure(agentDisclosure)
    const childDisclosure = agent.locator(
      "[data-agent-call][data-tool-call-id='agent-child-read'] [data-agent-call-trigger]",
    )
    await expect(agent.locator("[data-agent-run]")).toHaveCount(0)
    await expect(childDisclosure).toHaveAttribute("aria-expanded", "false")
    await expect(childDisclosure).toContainText("Read files")
    await childDisclosure.click()
    await expect(
      agent.locator("[data-tool-call-id='agent-child-read']"),
    ).toHaveCount(1)
    await expect(
      agent.getByText("Verified child evidence", { exact: true }),
    ).toBeVisible()
    await expect(
      page.locator("[data-tool-call-id='agent-child-read']"),
    ).toHaveCount(1)
    emit({
      type: "tool_end",
      tool_use_id: "agent-launch",
      tool_name: "Agent",
      status: "completed",
      ...rootScope,
    })
    await expect(agentDisclosure).toContainText("Running")
    messages = messages.map((message) =>
      message.task_id === "verified"
        ? { ...message, status: "completed", content: "Methods checked" }
        : message,
    )
    emit({
      type: "agent_status",
      task_id: "verified",
      status: "completed",
      description: "Methods checked",
      turn_id: turnId,
    })
    await expect(agentDisclosure).toContainText("Completed")
    await expect(backgroundDisclosure).toContainText("Running")
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("real agent, full tool/thought cards, Markdown math/code, questions, and viewport stay usable", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "u",
        role: "user",
        content: "Compare the result and explain $x^2$.",
      },
      {
        id: "think1",
        role: "assistant",
        kind: "thinking",
        content: "Reasoning one",
        turn_id: "t",
        parent_tool_use_id: null,
      },
      {
        id: "think2",
        role: "assistant",
        kind: "thinking",
        content: "Reasoning two",
        turn_id: "t",
        parent_tool_use_id: null,
      },
      {
        id: "tool1",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "tool1",
        parent_tool_use_id: null,
        input: { file_path: "methods.md" },
        content: "Full tool result",
        status: "completed",
        turn_id: "t",
      },
      {
        id: "task-a-launch",
        role: "assistant",
        kind: "tool",
        tool_name: "Agent",
        tool_use_id: "task-a-launch",
        parent_tool_use_id: null,
        input: { description: "Inspect experimental design" },
        status: "completed",
        turn_id: "t",
      },
      {
        id: "agent:task-a",
        role: "assistant",
        kind: "agent",
        task_id: "task-a",
        task_type: "local_agent",
        tool_use_id: "task-a-launch",
        turn_id: "t",
        content: "Inspect experimental design",
        status: "completed",
      },
      {
        id: "a",
        role: "assistant",
        content:
          "The result is $x^2$.\n\n```python\nprint('research')\n```\n\n[Open methods](methods.md) [Unsafe](../private)",
      },
    ],
  })
  try {
    await expect(page.locator(".katex")).toHaveCount(2)
    await expect(
      page.locator(".agent-activity[data-kind='thinking']"),
    ).toHaveCount(2)
    for (const { id, content } of [
      { id: "think1", content: "Reasoning one" },
      { id: "think2", content: "Reasoning two" },
    ]) {
      const thought = page.locator(
        `[data-agent-row='${id}'] .agent-activity[data-kind='thinking']`,
      )
      await openDisclosure(thought.locator("button[data-agent-disclosure]"))
      await expect(thought.getByText(content, { exact: true })).toBeVisible()
      await expect(
        thought.getByRole("button", { name: "Copy message", exact: true }),
      ).toBeVisible()
    }
    await openToolDetails(page, "tool1")
    await expect(
      page.getByText("Full tool result", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Open methods", exact: true })
      .click()
    assert.deepEqual(await page.evaluate("window.uiEvidence.artifacts"), [
      "methods.md",
    ])
    await expect(
      page.getByRole("button", { name: "Unsafe", exact: true }),
    ).toHaveCount(0)
    await input.fill("A follow-up question")
    await page.screenshot({
      path: "/tmp/llm4ad-agent-native-ui-1280.png",
      fullPage: false,
    })
    const bounds = await input.boundingBox()
    assert(bounds && bounds.y + bounds.height <= 720)
    const interaction = {
      id: "q1",
      tool_name: "AskUserQuestion",
      input: {
        questions: [
          {
            question: "Which comparison?",
            options: [
              { label: "Ablation", description: "Compare each component" },
              { label: "Baseline", description: "Compare the existing method" },
            ],
            multiSelect: false,
          },
        ],
      },
    }
    interactions = [interaction]
    emit({ type: "interaction", interaction })
    await page.getByLabel("Ablation", { exact: false }).check()
    await page
      .getByRole("button", { name: "Submit answer", exact: true })
      .click()
    await expect.poll(() => answers.length).toBe(1)
    assert.deepEqual(answers[0], {
      answers: { "Which comparison?": "Ablation" },
    })
    const approval = {
      id: "approval",
      tool_name: "ExitPlanMode",
      input: { plan: "Use the selected comparison" },
    }
    interactions = [approval]
    emit({ type: "interaction", interaction: approval })
    await page.getByRole("button", { name: "Approve", exact: true }).click()
    await expect.poll(() => answers.length).toBe(2)
    assert.equal(answers[1].approved, true)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("one conversation settings editor saves budgets and preferences without sending the draft", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Keep this unsent draft")
    await page
      .getByRole("button", { name: "Conversation settings", exact: true })
      .click()
    await page
      .getByLabel("Context window (tokens)", { exact: true })
      .fill("262144")
    await page
      .getByLabel("Maximum output (tokens)", { exact: true })
      .fill("65536")
    await page
      .getByLabel("Additional guidance", { exact: true })
      .fill("Explain the evidence before recommending a change.")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(
      page.getByRole("button", { name: "Conversation settings", exact: true }),
    ).toBeVisible()
    await expect(input).toHaveValue("Keep this unsent draft")
    assert.equal(sends.length, 0)
    await expect(
      page.getByLabel("Context window (tokens)", { exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Context and output", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Preferences", exact: true }),
    ).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test("top scrolling loads every history page, keeps the reading anchor during live output and bounds mounted rows", async () => {
  const rows = Array.from({ length: 360 }, (_, index) => ({
    id: `paged-${index + 1}`,
    role: "assistant",
    content: `Research observation ${index + 1}.\n\nA measurement with its full interpretation and supporting evidence.`,
  }))
  const { page, context, errors } = await setup({ rows, pageSize: 100 })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await expect(
      page.getByText("Research observation 360.", { exact: true }),
    ).toBeVisible()
    await expect
      .poll(() => page.locator(".agent-transcript-row").count())
      .toBeLessThan(60)
    holdOlder = true
    await history.focus()
    await history.press("Home")
    await expect.poll(() => historyRequests).toEqual([null, 261])
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toBeVisible()
    const anchor = await history.evaluate((element) => {
      const top = element.getBoundingClientRect().top
      const row = Array.from(
        element.querySelectorAll<HTMLElement>("[data-agent-row]"),
      ).find((row) => row.getBoundingClientRect().bottom > top)
      return {
        id: row!.dataset.agentRow!,
        offset: row!.getBoundingClientRect().top - top,
      }
    })
    const latest = {
      id: "paged-361",
      role: "assistant",
      ordinal: 361,
      content: "A new streamed measurement while reading history.",
    }
    messages.push(latest)
    emit({ type: "message", message: latest, ordinal: 361 })
    assert.equal(await history.evaluate((element) => element.scrollTop), 0)
    holdOlder = false
    release()
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toHaveCount(0)
    await expect
      .poll(async () => {
        const row = page.locator(`[data-agent-row="${anchor.id}"]`)
        if (!(await row.count())) return Infinity
        return Math.abs(
          (await row.evaluate(
            (element) => element.getBoundingClientRect().top,
          )) -
            (await history.boundingBox())!.y -
            anchor.offset,
        )
      })
      .toBeLessThan(24)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toBeVisible()
    await history.press("Home")
    await expect.poll(() => historyRequests.includes(161)).toBe(true)
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toHaveCount(0)
    await history.press("Home")
    await expect.poll(() => historyRequests.includes(61)).toBe(true)
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toHaveCount(0)
    await history.press("Home")
    await expect(
      page.getByText("Beginning of the conversation", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByText("Research observation 1.", { exact: true }),
    ).toBeVisible()
    await expect
      .poll(() => page.locator(".agent-transcript-row").count())
      .toBeLessThan(60)
    assert.deepEqual(historyRequests, [null, 261, 161, 61])
    await page
      .getByRole("button", { name: "Jump to latest", exact: true })
      .click()
    await expect(page.getByText(latest.content, { exact: true })).toBeVisible()
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("a failed older page stays retryable after unrelated SSE activity and retries its cursor only", async () => {
  const { page, context, errors } = await setup({
    rows: Array.from({ length: 130 }, (_, index) => ({
      id: `retry-${index + 1}`,
      role: "assistant",
      content: `Saved research item ${index + 1}.`,
    })),
    pageSize: 100,
  })
  try {
    historyFailures = 1
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await history.focus()
    await history.press("Home")
    const failure = history.getByRole("alert", {
      name: "Conversation history unavailable",
      exact: true,
    })
    await expect(failure).toBeVisible()
    const configured = configCount
    emit({ type: "artifact_changed", path: "unrelated-note.md" })
    await expect(failure).toBeVisible()
    assert.deepEqual(historyRequests, [null, 31])
    await failure.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(failure).toHaveCount(0)
    await history.press("Home")
    await expect(
      page.getByText("Saved research item 1.", { exact: true }),
    ).toBeVisible()
    assert.deepEqual(historyRequests, [null, 31, 31])
    assert.equal(configCount, configured)
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("a rewritten history can load its own pages while the obsolete page is still pending", async () => {
  const rows = Array.from({ length: 260 }, (_, index) => ({
    id: `revision-${index + 1}`,
    role: "assistant",
    content: `Saved branch item ${index + 1}.`,
  }))
  const { page, context, errors } = await setup({ rows, pageSize: 100 })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    holdOlder = true
    await history.focus()
    await history.press("Home")
    await expect.poll(() => historyRequests.includes(161)).toBe(true)
    await expect.poll(() => releases.length).toBe(1)
    messages = rows.slice(0, 140)
    historyRevision++
    emit({ type: "history_reset", history_revision: historyRevision })
    await expect
      .poll(() => historyRequests.filter((before) => before == null).length)
      .toBe(2)
    holdOlder = false
    await history.press("Home")
    await expect.poll(() => historyRequests.includes(41)).toBe(true)
    release()
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toHaveCount(0)
    await history.press("Home")
    await expect(
      page.getByText("Saved branch item 1.", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Jump to latest", exact: true })
      .click()
    await expect(
      page.getByText("Saved branch item 140.", { exact: true }),
    ).toBeVisible()
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    holdOlder = false
    release()
    await context.close()
  }
})

test("closed tool bodies are lazy and expanded groups survive a prepended page boundary", async () => {
  const { page, context, errors } = await setup({
    rows: [
      { id: "older-question", role: "user", content: "Inspect the references" },
      {
        id: "tool-prefix",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "tool-prefix",
        parent_tool_use_id: null,
        turn_id: "tools",
        content: "Earlier tool output",
        status: "completed",
      },
      {
        id: "tool-first",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "tool-first",
        parent_tool_use_id: null,
        turn_id: "tools",
        content: "First full tool output",
        status: "completed",
      },
      {
        id: "tool-second",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "tool-second",
        parent_tool_use_id: null,
        turn_id: "tools",
        content: "Last full tool output",
        status: "completed",
      },
      {
        id: "tool-summary",
        role: "assistant",
        content: "The references are consistent.",
      },
    ],
    pageSize: 3,
    olderHold: true,
  })
  try {
    const group = page.locator("[data-agent-run]")
    await expect(group).toHaveCount(1)
    await expect(group).toHaveAttribute("data-call-count", "2")
    const disclosure = group.locator("[data-agent-run-trigger]")
    await expect(disclosure).toHaveAttribute("aria-expanded", "false")
    await expect(
      page.getByText("Last full tool output", { exact: true }),
    ).toHaveCount(0)
    await disclosure.click()
    await openToolDetails(page, "tool-second")
    await expect(
      page.getByText("Last full tool output", { exact: true }),
    ).toBeVisible()
    await expect.poll(() => historyRequests).toContain(3)
    await expect(page.locator("[data-tool-call-id='tool-prefix']")).toHaveCount(
      0,
    )
    holdOlder = false
    release()
    const prefix = page.locator(
      "[data-agent-call][data-tool-call-id='tool-prefix']",
    )
    await expect(prefix.locator("[data-agent-call-trigger]")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
    await openToolDetails(page, "tool-prefix")
    await expect(
      page.getByText("Earlier tool output", { exact: true }),
    ).toBeVisible()
    await expect(disclosure).toHaveAttribute("aria-expanded", "true")
    await expect(
      group.locator("[data-agent-call][data-tool-call-id]"),
    ).toHaveCount(3)
    await expect(
      page.getByText("Last full tool output", { exact: true }),
    ).toBeVisible()
    assert.deepEqual(historyRequests, [null, 3])
    await disclosure.click()
    await expect(
      page.getByText("Last full tool output", { exact: true }),
    ).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    holdOlder = false
    release()
    await context.close()
  }
})

test("scrolling up keeps the reading position while new output arrives and composer grows within viewport", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `history-${index}`,
    role: "assistant",
    content: `Saved observation ${index}.\n\nThis paragraph describes a measurement and its interpretation.`,
  }))
  const { page, context, input } = await setup({ rows })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await history.evaluate((element) => {
      element.scrollTop = 0
    })
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toBeVisible()
    emit({
      type: "message",
      message: {
        id: "new-observation",
        role: "assistant",
        content: "Latest streamed observation",
      },
    })
    await expect
      .poll(() => history.evaluate((element) => element.scrollTop))
      .toBe(0)
    await page
      .getByRole("button", { name: "Jump to latest", exact: true })
      .click()
    await expect(
      page.getByText("Latest streamed observation", { exact: true }),
    ).toBeVisible()
    await input.fill("A long draft line\n".repeat(60))
    const bounds = await input.boundingBox()
    assert(bounds && bounds.height <= 217 && bounds.y + bounds.height <= 720)
    assert(
      await input.evaluate(
        (element) => element.scrollHeight > element.clientHeight,
      ),
    )
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: "/tmp/llm4ad-agent-native-ui-mobile.png" })
    const mobile = await input.boundingBox()
    assert(
      mobile &&
        mobile.x >= 0 &&
        mobile.x + mobile.width <= 390 &&
        mobile.y + mobile.height <= 844,
    )
  } finally {
    await context.close()
  }
})

for (const newerDraft of [null, "Typed after cancellation", ""] as const) {
  test(`reload reconciles only this tab's withdrawn turn and preserves ${newerDraft === null ? "the original request" : newerDraft ? "newer typing" : "an intentionally cleared draft"}`, async () => {
    const { page, context, input } = await setup()
    try {
      await input.fill("Restore my request after reconnect")
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click()
      await expect(input).toHaveValue("")
      await page
        .getByRole("button", { name: "Stop response", exact: true })
        .click()
      await expect.poll(() => cancels.length).toBe(1)
      const turnId = String(sends[0].turn_id)
      if (newerDraft != null) {
        await input.fill("A newer edit")
        await input.fill(newerDraft)
      }
      // Finish while no live stream can deliver the withdrawn terminal event.
      for (const stream of streams) stream.end()
      streams.clear()
      finish(true)
      await page.reload()
      const restored = page.getByRole("textbox", {
        name: "Message",
        exact: true,
      })
      await expect(restored).toHaveValue(
        newerDraft ?? "Restore my request after reconnect",
      )
      await expect.poll(() => turnReads).toEqual([turnId])
      assert.equal(sends.length, 1)
      assert.equal(cancels.length, 1)
      assert.equal(
        await page.evaluate(() =>
          sessionStorage.getItem(
            `llm4ad:agent-pending-turns:11111111-2222-4333-8444-555555555555:11111111222243338444555555555555-formatting`,
          ),
        ),
        null,
      )
      await page.reload()
      await expect(restored).toHaveValue(
        newerDraft ?? "Restore my request after reconnect",
      )
      assert.deepEqual(turnReads, [turnId])
      assert.equal(sends.length, 1)
    } finally {
      await context.close()
    }
  })
}

test("reloaded own-turn recovery preserves a concurrent other-window draft and ignores foreign owners", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Own pending request")
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect(input).toHaveValue("")
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect.poll(() => cancels.length).toBe(1)
    for (const stream of streams) stream.end()
    streams.clear()
    finish(true)
    holdTurnRead = true
    await page.reload()
    await expect.poll(() => turnReads.length).toBe(1)
    const newerOwnDraft = "This page's newer draft during recovery"
    await input.fill(newerOwnDraft)
    const other = await context.newPage()
    await other.goto(`${origin}/native-ui`)
    const otherInput = other.getByRole("textbox", {
      name: "Message",
      exact: true,
    })
    await expect(otherInput).toHaveValue("")
    await otherInput.fill("Other window's newer draft")
    assert.equal(turnReads.length, 1)
    holdTurnRead = false
    release()
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue(newerOwnDraft)
    await expect(otherInput).toHaveValue("Other window's newer draft")
    assert.equal((await savedDraft(page)).text, newerOwnDraft)
    assert.equal((await savedDraft(other)).text, "Other window's newer draft")
    await other.reload()
    await expect(otherInput).toHaveValue("Other window's newer draft")
    await expect(input).toHaveValue(newerOwnDraft)
    assert.equal(turnReads.length, 1)
    assert.equal(sends.length, 1)
    await expect
      .poll(() =>
        page.evaluate(() =>
          sessionStorage.getItem(
            `llm4ad:agent-pending-turns:11111111-2222-4333-8444-555555555555:11111111222243338444555555555555-formatting`,
          ),
        ),
      )
      .toBe(null)
  } finally {
    await context.close()
  }
})

for (const terminal of ["completed", "failed", "cancelled"] as const) {
  test(`reload clears own ${terminal} non-withdrawn ownership without restoring or resending`, async () => {
    const { page, context, input } = await setup()
    try {
      await input.fill("Request with durable work")
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click()
      await expect(input).toHaveValue("")
      const turnId = String(sends[0].turn_id)
      for (const stream of streams) stream.end()
      streams.clear()
      active = null
      messages.push({
        id: "durable-result",
        role: "assistant",
        content: "Keep this partial result",
        turn_id: turnId,
      })
      outcomes.set(turnId, {
        turn_id: turnId,
        state: terminal,
        withdrawn: false,
        withdrawn_text: null,
      })
      await page.reload()
      await expect(
        page.getByText("Keep this partial result", { exact: true }),
      ).toBeVisible()
      await expect(
        page.getByRole("textbox", { name: "Message", exact: true }),
      ).toHaveValue("")
      await expect.poll(() => turnReads).toEqual([turnId])
      await expect
        .poll(() =>
          page.evaluate(() =>
            sessionStorage.getItem(
              `llm4ad:agent-pending-turns:11111111-2222-4333-8444-555555555555:11111111222243338444555555555555-formatting`,
            ),
          ),
        )
        .toBe(null)
      assert.equal(sends.length, 1)
      assert.equal(cancels.length, 0)
    } finally {
      await context.close()
    }
  })
}

test("reload retains active ownership until its confirmed live withdrawal", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Still working after reload")
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    await expect(input).toHaveValue("")
    const turnId = String(sends[0].turn_id)
    await page.reload()
    await expect.poll(() => turnReads).toEqual([turnId])
    await expect(
      page.getByRole("button", { name: "Stop response", exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Stop response", exact: true })
      .click()
    await expect.poll(() => cancels.length).toBe(1)
    finish(true)
    await expect(
      page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Still working after reload")
    assert.equal(sends.length, 1)
    await expect
      .poll(() =>
        page.evaluate(() =>
          sessionStorage.getItem(
            `llm4ad:agent-pending-turns:11111111-2222-4333-8444-555555555555:11111111222243338444555555555555-formatting`,
          ),
        ),
      )
      .toBe(null)
  } finally {
    await context.close()
  }
})

test("initial layout and composer resizing keep a short conversation free of jump prompts", async () => {
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "passive-layout",
        role: "assistant",
        content: "A short current response.",
      },
    ],
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const jump = page.getByRole("button", {
      name: "Jump to latest",
      exact: true,
    })
    await expect(jump).toHaveCount(0)
    await input.fill("Unsent draft line.\n".repeat(30))
    await page
      .getByRole("button", { name: "Conversation settings", exact: true })
      .click()
    await page.keyboard.press("Escape")
    await expect(jump).toHaveCount(0)
    emit({
      type: "text_delta",
      message_id: "passive-layout",
      text: " An additional short result.",
    })
    await expect(page.getByText(/An additional short result\./)).toBeVisible()
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(jump).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

for (const gesture of ["Home", "PageUp", "ArrowUp", "wheel"] as const) {
  test(`a short transcript ignores ${gesture} without showing a jump button or losing streaming follow`, async () => {
    const { page, context, errors } = await setup({
      rows: [
        {
          id: "short-stream",
          role: "assistant",
          content: "A short saved response.",
        },
      ],
    })
    try {
      const history = page.getByRole("log", {
        name: "Conversation history",
        exact: true,
      })
      const overflow = () =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        )
      const jump = page.getByRole("button", {
        name: "Jump to latest",
        exact: true,
      })
      await expect.poll(overflow).toBeLessThanOrEqual(2)
      await expect(jump).toHaveCount(0)
      await history.focus()
      if (gesture === "wheel") {
        await history.hover()
        await page.mouse.wheel(0, -40)
      } else await history.press(gesture)
      await expect(jump).toHaveCount(0)
      emit({
        type: "text_delta",
        message_id: "short-stream",
        text: `\n\n${"Additional measured evidence.\n\n".repeat(35)}`,
      })
      await expect.poll(overflow).toBeGreaterThan(100)
      await expect
        .poll(() =>
          history.evaluate(
            (element) =>
              element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(2)
      await expect(jump).toHaveCount(0)
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  })
}

test("Home preserves the top when a newly resized transcript has not scrolled yet", async () => {
  const { page, context } = await setup({
    rows: [
      {
        id: "resize-key",
        role: "assistant",
        content: "Read this response before following any newer output.",
      },
    ],
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(2)
    await page.evaluate(() => {
      document.querySelector("main")!.style.height = "240px"
      const box = document.querySelector<HTMLElement>(".agent-history")!
      box.scrollTop = 0
      box.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      )
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(2)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toBeVisible()
    await expect
      .poll(() => history.evaluate((element) => element.scrollTop))
      .toBe(0)
    emit({
      type: "text_delta",
      message_id: "resize-key",
      text: `\n\n${"Additional streamed evidence.\n\n".repeat(20)}`,
    })
    await expect
      .poll(() => history.evaluate((element) => element.scrollTop))
      .toBe(0)
  } finally {
    await context.close()
  }
})

test("a viewport that grows past all messages clears stale jump state and restores following", async () => {
  const { page, context, errors } = await setup({
    rows: Array.from({ length: 5 }, (_, index) => ({
      id: `resize-${index}`,
      role: "assistant",
      content: `Saved measurement ${index}.\n\nExplanation of the evidence.`,
    })),
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const jump = page.getByRole("button", {
      name: "Jump to latest",
      exact: true,
    })
    await page.setViewportSize({ width: 1280, height: 420 })
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(100)
    await history.focus()
    await history.press("Home")
    await expect(jump).toBeVisible()
    await jump.focus()
    await page.setViewportSize({ width: 1280, height: 1600 })
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(jump).toHaveCount(0)
    await expect(history).toBeFocused()
    emit({
      type: "message",
      message: {
        id: "after-resize",
        role: "assistant",
        content: "New evidence after resize.\n\n".repeat(70),
      },
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(jump).toHaveCount(0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("collapsing long tool output clears the jump button when the conversation fits again", async () => {
  const { page, context, errors } = await setup({
    rows: [
      {
        id: "collapsible-output",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "collapsible-output",
        parent_tool_use_id: null,
        status: "completed",
        content: "Full output with evidence.\n".repeat(80),
      },
      { id: "after-collapse", role: "assistant", content: "A concise result." },
    ],
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const summary = page.locator(
      "[data-agent-call][data-tool-call-id='collapsible-output'] [data-agent-call-trigger]",
    )
    const jump = page.getByRole("button", {
      name: "Jump to latest",
      exact: true,
    })
    await openDisclosure(summary)
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(100)
    await history.focus()
    await history.press("Home")
    await expect(jump).toBeVisible()
    await summary.click()
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(jump).toHaveCount(0)
    emit({
      type: "text_delta",
      message_id: "after-collapse",
      text: `\n\n${"New explanation.\n\n".repeat(40)}`,
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("scrolling a nested tool result does not pause the surrounding transcript", async () => {
  const { page, context, errors } = await setup({
    rows: [
      ...Array.from({ length: 6 }, (_, index) => ({
        id: `before-nested-${index}`,
        role: "assistant",
        content: `Previous measurement ${index}.\n\nContext for the result.`,
      })),
      {
        id: "nested-output",
        role: "assistant",
        kind: "tool",
        tool_name: "Read",
        tool_use_id: "nested-output",
        parent_tool_use_id: null,
        status: "completed",
        content: "Nested scroll evidence.\n".repeat(80),
      },
      { id: "nested-follow", role: "assistant", content: "A concise result." },
    ],
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await openToolDetails(page, "nested-output")
    await page
      .getByRole("button", { name: "Jump to latest", exact: true })
      .click()
    const output = page.locator("[data-tool-call-id='nested-output'] pre")
    await output.evaluate((element) => {
      element.style.maxHeight = "100px"
      element.style.overflowY = "auto"
      element.scrollTop = 200
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(output).toBeInViewport()
    const outputBounds = (await output.boundingBox())!
    const viewportBounds = (await history.boundingBox())!
    const outerTop = await history.evaluate((element) => element.scrollTop)
    await page.mouse.move(
      outputBounds.x + 10,
      (Math.max(outputBounds.y, viewportBounds.y) +
        Math.min(
          outputBounds.y + outputBounds.height,
          viewportBounds.y + viewportBounds.height,
        )) /
        2,
    )
    assert.equal(
      await history.evaluate((element) => element.scrollTop),
      outerTop,
    )
    await page.mouse.wheel(0, -30)
    await expect
      .poll(() => output.evaluate((element) => element.scrollTop))
      .toBeLessThan(200)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    await output.evaluate((element) => {
      const block = element as HTMLElement
      block.tabIndex = 0
      block.scrollTop = 0
      block.focus({ preventScroll: true })
    })
    assert.equal(
      await output.evaluate((element) => document.activeElement === element),
      true,
    )
    await page.keyboard.press("PageDown")
    await expect
      .poll(() => output.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    emit({
      type: "text_delta",
      message_id: "nested-follow",
      text: `\n\n${"Streaming additional observations.\n\n".repeat(40)}`,
    })
    await expect(
      page.locator("[data-message-id='nested-follow']"),
    ).toContainText("Streaming additional observations.")
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

for (const streaming of [false, true]) {
  test(`repeated upward wheel gestures keep reading monotonic with open disclosures ${streaming ? "while output grows" : "without ongoing output"}`, async () => {
    const turnId = "continuous-wheel-turn"
    const scope = { turn_id: turnId, parent_tool_use_id: null }
    const { page, context, errors } = await setup({
      activity: streaming ? { turn_id: turnId, state: "running" } : undefined,
      rows: [
        ...Array.from({ length: 60 }, (_, index) => ({
          id: `continuous-wheel-${index}`,
          ordinal: index + 1,
          role: "assistant",
          content: `Research observation ${index}.\n\n${"Measured evidence and its interpretation remain available.\n\n".repeat(2 + (index % 4))}`,
        })),
        {
          id: "continuous-wheel-thought",
          ordinal: 61,
          role: "assistant",
          kind: "thinking",
          content: "Original reasoning evidence.\n".repeat(8),
          status: "completed",
          ...scope,
        },
        {
          id: "continuous-wheel-tool",
          ordinal: 62,
          tool_use_id: "continuous-wheel-tool",
          role: "assistant",
          kind: "tool",
          tool_name: "Read",
          input: { file_path: "evidence.md" },
          content: "Original tool evidence.\n".repeat(6),
          status: streaming ? "running" : "completed",
          ...scope,
        },
        {
          id: "continuous-wheel-live",
          ordinal: 63,
          role: "assistant",
          content: "The current response is still readable.",
          ...scope,
        },
      ],
    })
    const tracePath = `/tmp/llm4ad-ai-elements-wheel-${streaming ? "streaming" : "static"}-red.json`
    let trace: WheelReadingTrace | undefined
    try {
      const history = page.getByRole("log", {
        name: "Conversation history",
        exact: true,
      })
      const thought = page.locator(
        ".agent-activity[data-kind='thinking'] button[data-agent-disclosure]",
      )
      const tool = page.locator(
        "[data-agent-call][data-tool-call-id='continuous-wheel-tool'] [data-agent-call-trigger]",
      )
      await openDisclosure(thought)
      await openDisclosure(tool)
      await expect(thought).toHaveAttribute("aria-expanded", "true")
      await expect(tool).toHaveAttribute("aria-expanded", "true")
      await history.focus()
      await history.press("End")
      await expect
        .poll(() =>
          history.evaluate(
            (element) =>
              element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(2)
      const bounds = (await history.boundingBox())!
      await page.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      await startWheelReadingTrace(page)
      for (let index = 1; index <= 12; index++) {
        await page.evaluate((gesture) => {
          ;(
            window as unknown as { uiWheelProbe: WheelReadingProbe }
          ).uiWheelProbe.gesture = gesture
        }, index)
        await page.mouse.wheel(0, -160)
        if (streaming) {
          const text = `\n\nWheel stream chunk ${index}. ${"New measurements expand the response below the reader. ".repeat(3)}`
          messages = messages.map((row) =>
            row.id === "continuous-wheel-live"
              ? { ...row, content: String(row.content) + text }
              : row,
          )
          emit({
            type: "text_delta",
            message_id: "continuous-wheel-live",
            ordinal: 63,
            text,
            ...scope,
          })
          if (index === 4) {
            const content = "The tool returned additional evidence.\n".repeat(
              60,
            )
            messages = messages.map((row) =>
              row.id === "continuous-wheel-tool"
                ? { ...row, content, status: "completed" }
                : row,
            )
            emit({
              type: "tool_end",
              tool_use_id: "continuous-wheel-tool",
              ordinal: 62,
              status: "completed",
              content,
              ...scope,
            })
          }
        }
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
            ),
        )
      }
      trace = await page.evaluate(() =>
        (
          window as unknown as { uiWheelProbe: WheelReadingProbe }
        ).uiWheelProbe.stop(),
      )
      assert.equal(trace.wheels.length, 12)
      assert(
        trace.wheels.every((wheel) => wheel.delta === -160 && !wheel.nested),
      )
      const frames = trace.frames.filter((frame) => frame.first)
      const snapbacks = frames.flatMap((frame, index) => {
        const previous = frames[index - 1]
        if (!previous || frame.gesture === 0) return []
        const before = previous.first!
        const after = frame.first!
        return after.index > before.index ||
          (after.index === before.index && after.offset < before.offset - 2)
          ? [{ before: previous, after: frame }]
          : []
      })
      assert.deepEqual(
        snapbacks.slice(0, 6),
        [],
        `Repeated upward wheel gestures moved reading back down; frame trace: ${tracePath}`,
      )
      assert(
        frames[frames.length - 1].first!.index < frames[0].first!.index,
        "Repeated real wheel input must reach earlier visible rows",
      )
      await expect(
        page.getByRole("button", { name: "Jump to latest", exact: true }),
      ).toBeVisible()
      assert.equal(sends.length, 0)
      assert.equal(cancels.length, 0)
      assert.deepEqual(errors, [])
    } finally {
      trace ??= await page.evaluate(() =>
        (
          window as unknown as { uiWheelProbe?: WheelReadingProbe }
        ).uiWheelProbe?.stop(),
      )
      if (trace) await writeFile(tracePath, JSON.stringify(trace, null, 2))
      await context.close()
    }
  })
}

test("a one-pixel wheel within bottom tolerance does not leave streaming follow paused", async () => {
  const { page, context } = await setup({
    rows: Array.from({ length: 12 }, (_, index) => ({
      id: `tiny-wheel-${index}`,
      role: "assistant",
      content: `Saved result ${index}.\n\nThe latest evidence is visible.`,
    })),
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const distance = () =>
      history.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      )
    await expect.poll(distance).toBeLessThanOrEqual(2)
    await history.hover()
    await page.mouse.wheel(0, -1)
    await expect.poll(distance).toBeGreaterThan(0)
    await expect.poll(distance).toBeLessThanOrEqual(2)
    emit({
      type: "text_delta",
      message_id: "tiny-wheel-11",
      text: `\n\n${"Additional current evidence.\n\n".repeat(30)}`,
    })
    await expect(
      page.locator('[data-message-id="tiny-wheel-11"]'),
    ).toContainText("Additional current evidence.")
    await expect.poll(distance).toBeLessThanOrEqual(2)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test("a small upward wheel during streaming pauses follow until the actual bottom", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `small-scroll-${index}`,
    role: "assistant",
    content: `Observation ${index}.\n\nEvidence remains available while the response streams.`,
  }))
  rows.push({
    id: "small-live-stream",
    role: "assistant",
    content: "Response begins here.",
  })
  const { page, context } = await setup({ rows })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    const distance = () =>
      history.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      )
    await expect.poll(distance).toBeLessThanOrEqual(2)
    await history.hover()
    await page.mouse.wheel(0, -12)
    await expect.poll(distance).toBeGreaterThan(2)
    assert((await distance()) < 80)
    const pausedTop = await history.evaluate((element) => element.scrollTop)
    for (const index of [1, 2]) {
      emit({
        type: "text_delta",
        message_id: "small-live-stream",
        text: `\n\nStream chunk ${index}: additional evidence for the current response.`,
      })
      await expect(
        page.locator('[data-message-id="small-live-stream"]'),
      ).toContainText(`Stream chunk ${index}`)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      assert(
        (await history.evaluate((element) => element.scrollTop)) <=
          pausedTop + 1,
      )
    }
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toBeVisible()
    // Scrolling back to the actual bottom resumes normal streaming follow.
    await history.evaluate((element) => {
      element.scrollTop = element.scrollHeight - element.clientHeight - 1
    })
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    emit({
      type: "text_delta",
      message_id: "small-live-stream",
      text: "\n\nResumed streaming at the bottom.",
    })
    await expect(
      page.locator('[data-message-id="small-live-stream"]'),
    ).toContainText("Resumed streaming")
    await expect.poll(distance).toBeLessThanOrEqual(2)
  } finally {
    await context.close()
  }
})

test("upward keyboard navigation pauses streaming follow until Jump to latest", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: `keyboard-scroll-${index}`,
    role: "assistant",
    content: `Observation ${index}.\n\nInspect the saved evidence without moving to a new response.`,
  }))
  rows.push({
    id: "keyboard-live-stream",
    role: "assistant",
    content: "Response begins here.",
  })
  const { page, context } = await setup({ rows })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    for (const key of ["ArrowUp", "PageUp", "Home"]) {
      await history.focus()
      await history.press(key)
      await expect(
        page.getByRole("button", { name: "Jump to latest", exact: true }),
      ).toBeVisible()
      await expect
        .poll(() =>
          history.evaluate(
            (element) =>
              element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeGreaterThan(2)
      const pausedTop = await history.evaluate((element) => element.scrollTop)
      emit({
        type: "text_delta",
        message_id: "keyboard-live-stream",
        text: `\n\nAdditional streamed evidence after ${key}.`,
      })
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      assert(
        (await history.evaluate((element) => element.scrollTop)) <=
          pausedTop + 1,
      )
      await page
        .getByRole("button", { name: "Jump to latest", exact: true })
        .click()
      await expect(
        page.locator('[data-message-id="keyboard-live-stream"]'),
      ).toContainText(`after ${key}`)
      await expect(
        page.getByRole("button", { name: "Jump to latest", exact: true }),
      ).toHaveCount(0)
      await expect
        .poll(() =>
          history.evaluate(
            (element) =>
              element.scrollHeight - element.clientHeight - element.scrollTop,
          ),
        )
        .toBeLessThanOrEqual(2)
    }
    assert.equal(sends.length, 0)
  } finally {
    await context.close()
  }
})

test("current SDK progress is visible in two windows, restores on reload and clears on cancellation", async () => {
  const turnId = "shared-progress-turn"
  const phase = (value: string, extra: Record<string, unknown> = {}) => ({
    turn_id: turnId,
    phase: value,
    source: "sdk",
    updated_at: "2026-12-08T03:30:00Z",
    ...extra,
  })
  const { page, context, input, errors } = await setup({
    rows: [
      {
        id: "existing-user",
        role: "user",
        content: "Prepare the first research stage",
        turn_id: turnId,
      },
    ],
    activity: { turn_id: turnId, state: "running" },
    progress: phase("waiting_model"),
  })
  const otherContext = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  })
  const observer = await otherContext.newPage()
  try {
    await observer.goto(`${origin}/native-ui?lang=en`)
    await expect.poll(() => streams.size).toBe(2)
    const status = page.locator(".agent-turn-status")
    const otherStatus = observer.locator(".agent-turn-status")
    await expect(status).toHaveAttribute("data-runtime-phase", "waiting_model")
    await expect(otherStatus).toHaveAttribute(
      "data-runtime-phase",
      "waiting_model",
    )
    await expect(status).toContainText("Waiting")
    await input.fill("Keep the sender draft")
    const otherInput = observer.getByRole("textbox", {
      name: "Message",
      exact: true,
    })
    await otherInput.fill("Keep the observer draft")
    runtimeStatus = phase("retrying", {
      retry_attempt: 2,
      max_retries: 6,
      retry_delay_ms: 3000,
      http_status: 503,
    })
    emit({ type: "runtime_status", runtime_status: runtimeStatus })
    await expect(status).toHaveAttribute("data-runtime-phase", "retrying")
    await expect(otherStatus).toHaveAttribute("data-runtime-phase", "retrying")
    await expect(status).toContainText("2")
    await expect(otherStatus).toContainText("503")
    await observer.reload()
    await expect(observer.locator(".agent-turn-status")).toHaveAttribute(
      "data-runtime-phase",
      "retrying",
    )
    await expect(otherInput).toHaveValue("Keep the observer draft")
    await expect(input).toHaveValue("Keep the sender draft")
    emit({
      type: "runtime_status",
      turn_id: "older-turn",
      runtime_status: { ...phase("compacting"), turn_id: "older-turn" },
    })
    await expect(status).toHaveAttribute("data-runtime-phase", "retrying")
    active = { turn_id: turnId, state: "cancelling" }
    runtimeStatus = null
    emit({ type: "turn_cancelling", turn_id: turnId })
    await expect(status).toHaveText("Stopping…")
    await expect(otherStatus).toHaveText("Stopping…")
    emit({
      type: "runtime_status",
      turn_id: turnId,
      runtime_status: phase("retrying", { retry_attempt: 3 }),
    })
    await expect(status).toHaveText("Stopping…")
    active = null
    emit({
      type: "turn_finished",
      turn_id: turnId,
      state: "cancelled",
      withdrawn: false,
    })
    await expect(status).toHaveCount(0)
    await expect(otherStatus).toHaveCount(0)
    await expect(input).toHaveValue("Keep the sender draft")
    await expect(otherInput).toHaveValue("Keep the observer draft")
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await otherContext.close()
    await context.close()
  }
})

test("cancelled tool and task labels survive both windows and reload without decorating reasoning", async () => {
  const turnId = "native-interruption-turn"
  const { page, context, input, errors } = await setup({
    activity: { turn_id: turnId, state: "running" },
    rows: [
      {
        id: turnId,
        role: "user",
        turn_id: turnId,
        content: "Inspect this stage",
      },
      {
        id: "native-thought",
        role: "assistant",
        kind: "thinking",
        turn_id: turnId,
        status: "running",
        content: "Partial reasoning retained.",
      },
      {
        id: "native-unfinished",
        role: "assistant",
        kind: "tool",
        tool_use_id: "native-unfinished",
        tool_name: "Read",
        parent_tool_use_id: null,
        turn_id: turnId,
        status: "running",
      },
      {
        id: "native-finished",
        role: "assistant",
        kind: "tool",
        tool_use_id: "native-finished",
        tool_name: "Glob",
        parent_tool_use_id: null,
        turn_id: turnId,
        status: "completed",
        content: "Existing result retained.",
      },
      {
        id: "native-task-row",
        role: "assistant",
        kind: "agent",
        task_id: "native-task",
        task_type: "local_agent",
        turn_id: turnId,
        status: "running",
        content: "Partial task retained.",
      },
    ],
  })
  const otherContext = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  })
  const observer = await otherContext.newPage()
  try {
    await observer.goto(`${origin}/native-ui?lang=en`)
    await expect.poll(() => streams.size).toBe(2)
    const otherInput = observer.getByRole("textbox", {
      name: "Message",
      exact: true,
    })
    await input.fill("Sender draft remains independent")
    await otherInput.fill("Observer draft remains independent")
    messages = messages.map((row) =>
      row.status === "running" ? { ...row, status: "interrupted" } : row,
    )
    active = null
    emit({
      type: "turn_finished",
      turn_id: turnId,
      state: "cancelled",
      withdrawn: false,
    })
    const expectInterrupted = async (view: Page) => {
      const thought = view.locator('[data-kind="thinking"]')
      await expect(thought).toBeVisible()
      await expect(thought.locator(".agent-execution-status")).toHaveCount(0)
      for (const selector of [
        "[data-agent-run-trigger]",
        '[data-task-id="native-task"]',
      ]) {
        const badge = view
          .locator(selector)
          .locator('.agent-execution-status[data-state="interrupted"]')
        await expect(badge).toBeVisible()
        await expect(badge).toHaveText("Interrupted")
      }
      await expect(
        view.locator('[data-agent-run-trigger] [data-state="completed"]'),
      ).toHaveCount(0)
      await expect(
        view.getByRole("button", { name: "Stop response", exact: true }),
      ).toHaveCount(0)
    }
    await expectInterrupted(page)
    await expectInterrupted(observer)
    await observer.reload()
    await expectInterrupted(observer)
    await openDisclosure(
      observer.locator('[data-kind="thinking"] [data-agent-disclosure]'),
    )
    await expect(
      observer.locator('[data-kind="thinking"] .agent-markdown'),
    ).toHaveText("Partial reasoning retained.")
    await openDisclosure(observer.locator("[data-agent-run-trigger]"))
    await expect(
      observer.locator(
        '[data-tool-call-id="native-unfinished"] [data-state="interrupted"]',
      ),
    ).toBeVisible()
    await expect(
      observer.locator(
        '[data-tool-call-id="native-finished"] [data-state="completed"]',
      ),
    ).toBeVisible()
    await expect(input).toHaveValue("Sender draft remains independent")
    await expect(otherInput).toHaveValue("Observer draft remains independent")
    await observer.screenshot({
      path: "/tmp/llm4ad-state-alignment-native-cancel.png",
    })
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await otherContext.close()
    await context.close()
  }
})

test("a folded recent window prepares useful earlier pages without leaving the latest position", async () => {
  const rows: Row[] = Array.from({ length: 400 }, (_, index) =>
    index < 200
      ? {
          id: `recent-window-${index + 1}`,
          role: "assistant",
          content: `Window observation ${index + 1}.\n\nThe earlier research context contains a measurement and its interpretation.`,
        }
      : {
          id: `recent-window-${index + 1}`,
          role: "assistant",
          kind: "tool",
          tool_name: index % 2 ? "Read" : "Glob",
          tool_use_id: `recent-call-${index + 1}`,
          parent_tool_use_id: null,
          turn_id: "recent-window-turn",
          content: `Retained tool output ${index + 1}.`,
          status: "completed",
        },
  )
  const { page, context, errors } = await setup({ rows, pageSize: 100 })
  try {
    await expect.poll(() => historyRequests).toEqual([null, 301, 201])
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect
      .poll(() =>
        history.evaluate(
          (element) => element.scrollHeight / element.clientHeight,
        ),
      )
      .toBeGreaterThan(2)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("a bounded fitting history window accepts serial upward wheel, keyboard and touch input", async () => {
  const total = 600
  const rows: Row[] = Array.from({ length: total }, (_, index) => ({
    id: `fitting-window-${index + 1}`,
    role: "assistant",
    kind: "tool",
    tool_name: index % 2 ? "Read" : "Glob",
    tool_use_id: `fitting-call-${index + 1}`,
    parent_tool_use_id: null,
    turn_id: "fitting-window-turn",
    content: `Synthetic retained output ${index + 1}.`,
    status: "completed",
  }))
  const { page, context, errors } = await setup({
    rows,
    pageSize: 100,
    hasTouch: true,
  })
  const history = page.getByRole("log", {
    name: "Conversation history",
    exact: true,
  })
  const run = history.locator("[data-agent-run]")
  const geometry = () =>
    history.evaluate((element) => ({
      top: element.scrollTop,
      height: element.scrollHeight,
      viewport: element.clientHeight,
      remaining:
        element.scrollHeight - element.clientHeight - element.scrollTop,
    }))
  try {
    await expect(run).toHaveCount(1)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let frames = 0
          const tick = () => {
            if (++frames === 30) resolve()
            else requestAnimationFrame(tick)
          }
          requestAnimationFrame(tick)
        }),
    )
    const initialRequests = [...historyRequests]
    const initialCalls = Number(await run.getAttribute("data-call-count"))
    const firstCursor = total - initialCalls + 1
    const initialGeometry = await geometry()
    console.info(
      "Fitting window before input",
      JSON.stringify({
        requests: initialRequests,
        calls: initialCalls,
        ...initialGeometry,
      }),
    )
    assert(
      initialRequests.length <= 3,
      "Initial preparation exceeded three total pages",
    )
    assert(
      initialGeometry.height - initialGeometry.viewport <= 2,
      `Collapsed calls unexpectedly manufactured overflow: ${JSON.stringify(initialGeometry)}`,
    )
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    holdOlder = true
    const bounds = (await history.boundingBox())!
    await page.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2)
    historyInputPhase = "wheel"
    await page.mouse.wheel(0, -180)
    await expect
      .poll(() => historyRequests, { timeout: 3000 })
      .toEqual([...initialRequests, firstCursor])
    for (let index = 0; index < 4; index++) await page.mouse.wheel(0, -180)
    assert.deepEqual(historyRequests, [...initialRequests, firstCursor])
    assert.equal(olderRequestsActive, 1)
    historyInputPhase = "wheel release"
    release()
    await expect(run).toHaveAttribute(
      "data-call-count",
      String(initialCalls + 100),
    )
    await expect.poll(() => olderRequestsActive).toBe(0)

    await history.focus()
    historyInputPhase = "keyboard"
    await history.press("PageUp")
    await expect
      .poll(() => historyRequests)
      .toEqual([...initialRequests, firstCursor, firstCursor - 100])
    await history.press("ArrowUp")
    await history.press("PageUp")
    assert.equal(olderRequestsActive, 1)
    assert.equal(historyRequests.length, initialRequests.length + 2)
    historyInputPhase = "keyboard release"
    release()
    await expect(run).toHaveAttribute(
      "data-call-count",
      String(initialCalls + 200),
    )
    await expect.poll(() => olderRequestsActive).toBe(0)

    const fallback = history.getByRole("button", {
      name: "Load earlier messages",
      exact: true,
    })
    const concealed = await fallback.evaluate((element) => {
      const style = getComputedStyle(element)
      const bounds = element.getBoundingClientRect()
      return (
        bounds.width <= 1 ||
        bounds.height <= 1 ||
        style.clip !== "auto" ||
        style.clipPath !== "none" ||
        style.opacity === "0" ||
        style.visibility === "hidden"
      )
    })
    assert.equal(
      concealed,
      true,
      "The manual fallback must not be the ordinary fitting-history affordance",
    )
    await history.focus()
    await history.press("Tab")
    console.info(
      "Fitting fallback after Tab",
      JSON.stringify({
        requests: historyRequests,
        focus: await page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          text: document.activeElement?.textContent?.slice(0, 100),
          focusVisible: document.activeElement?.matches(":focus-visible"),
        })),
      }),
    )
    await expect(fallback).toBeFocused()
    await expect(fallback).toBeInViewport()
    assert.equal(
      await fallback.evaluate((element) => element.matches(":focus-visible")),
      true,
    )
    const focusedBounds = (await fallback.boundingBox())!
    assert(focusedBounds.width > 1 && focusedBounds.height > 1)
    assert.equal(historyRequests.length, initialRequests.length + 2)

    const touch = await context.newCDPSession(page)
    const point = { x: bounds.x + 8, y: bounds.y + bounds.height / 3 }
    historyInputPhase = "touch"
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ ...point, id: 1 }],
    })
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ ...point, y: point.y + 80, id: 1 }],
    })
    await touch.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    })
    await expect
      .poll(() => historyRequests)
      .toEqual([
        ...initialRequests,
        firstCursor,
        firstCursor - 100,
        firstCursor - 200,
      ])
    release()
    await expect(run).toHaveAttribute(
      "data-call-count",
      String(initialCalls + 300),
    )
    await expect.poll(() => olderRequestsActive).toBe(0)
    await touch.detach()
    assert.equal(
      maxOlderRequestsActive,
      1,
      "Upward gestures started parallel keyset requests",
    )
    assert.deepEqual(
      initialRequests,
      [null, 501, 401],
      "Fitting preparation must stop after three pages",
    )
    await expect(
      history.getByText("Beginning of the conversation", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    console.info(
      "Fitting window final evidence",
      JSON.stringify({
        requests: historyRequests,
        maxOlderRequestsActive,
        olderRequestsActive,
        waitingGates: releases.length,
        calls: await run.getAttribute("data-call-count"),
        lifecycle: historyRequestLifecycle,
        geometry: await geometry(),
      }),
    )
    holdOlder = false
    release()
    await context.close()
  }
})

test("measured history coverage skips a tall first page and stops preparation after a sufficient second page", async () => {
  const fixtures = [
    { name: "already tall", collapsedLatest: false, requests: [null] },
    {
      name: "sufficient second page",
      collapsedLatest: true,
      requests: [null, 301],
    },
  ]
  for (const fixture of fixtures) {
    const { page, context, errors } = await setup({
      rows: Array.from({ length: 400 }, (_, index) =>
        fixture.collapsedLatest && index >= 300
          ? {
              id: `coverage-call-${index + 1}`,
              role: "assistant",
              kind: "tool",
              tool_use_id: `coverage-call-${index + 1}`,
              tool_name: "Read",
              parent_tool_use_id: null,
              turn_id: "coverage-turn",
              status: "completed",
              content: `Synthetic retained output ${index + 1}.`,
            }
          : {
              id: `coverage-message-${index + 1}`,
              role: "assistant",
              content: `Tall history observation ${index + 1}.\n\nA complete measurement retains its interpretation and supporting evidence.`,
            },
      ),
      pageSize: 100,
    })
    try {
      const history = page.getByRole("log", {
        name: "Conversation history",
        exact: true,
      })
      await expect.poll(() => historyRequests).toEqual(fixture.requests)
      await expect
        .poll(() =>
          history.evaluate(
            (element) => element.scrollHeight / element.clientHeight,
          ),
        )
        .toBeGreaterThanOrEqual(2)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            let frames = 0
            const tick = () => {
              if (++frames === 30) resolve()
              else requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          }),
      )
      const geometry = await history.evaluate((element) => ({
        top: element.scrollTop,
        height: element.scrollHeight,
        viewport: element.clientHeight,
        remaining:
          element.scrollHeight - element.clientHeight - element.scrollTop,
      }))
      console.info(
        "Measured coverage evidence",
        JSON.stringify({
          fixture: fixture.name,
          requests: historyRequests,
          geometry,
        }),
      )
      assert.deepEqual(historyRequests, fixture.requests)
      assert(
        geometry.remaining <= 2,
        `Recent preparation moved away from latest: ${JSON.stringify(geometry)}`,
      )
      if (!fixture.collapsedLatest)
        await expect(
          page.getByText("Tall history observation 400.", { exact: true }),
        ).toBeInViewport()
      await expect(
        page.getByRole("button", { name: "Jump to latest", exact: true }),
      ).toHaveCount(0)
      assert.equal(maxOlderRequestsActive, fixture.requests.length > 1 ? 1 : 0)
      assert.equal(sends.length, 0)
      assert.deepEqual(errors, [])
      if (!fixture.collapsedLatest) {
        const fallback = history.getByRole("button", {
          name: "Load earlier messages",
          exact: true,
        })
        await history.focus()
        await history.press("Tab")
        console.info(
          "Tall fallback after Tab",
          JSON.stringify({
            requests: historyRequests,
            focus: await page.evaluate(() => ({
              tag: document.activeElement?.tagName,
              text: document.activeElement?.textContent?.slice(0, 100),
              focusVisible: document.activeElement?.matches(":focus-visible"),
            })),
          }),
        )
        await expect(fallback).toBeFocused()
        await expect(fallback).toBeInViewport()
        assert.equal(
          await fallback.evaluate((element) =>
            element.matches(":focus-visible"),
          ),
          true,
        )
        assert.deepEqual(historyRequests, [null])
        holdOlder = true
        await fallback.press("Enter")
        await expect.poll(() => historyRequests).toEqual([null, 301])
        await expect(fallback).toHaveAttribute("aria-disabled", "true")
        await expect(fallback).toBeFocused()
        await fallback.press("Enter")
        assert.deepEqual(historyRequests, [null, 301])
        release()
        await expect(fallback).toHaveAttribute("aria-disabled", "false")
        await expect(fallback).toBeFocused()
        await page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        )
        assert.deepEqual(historyRequests, [null, 301])
        assert.equal(olderRequestsActive, 0)
        assert.equal(maxOlderRequestsActive, 1)
      }
    } finally {
      holdOlder = false
      release()
      await context.close()
    }
  }
})

test("recent-page preparation recovers verified subagents from the anonymized 133-row native history", async () => {
  const fixture = JSON.parse(
    await readFile(
      new URL(
        "./fixtures/agent-subagent-native-positive.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { messages: Row[] }
  assert.equal(fixture.messages.length, 133)
  const tools = fixture.messages.filter((row) => row.kind === "tool")
  assert.equal(tools.length, 112)
  assert.equal(new Set(tools.map((row) => row.tool_use_id)).size, 112)
  const launches = tools.filter((row) => row.tool_name === "Agent")
  assert.equal(launches.length, 2)
  assert(launches.every((launch) => fixture.messages.indexOf(launch) < 33))
  const owners = launches.map((launch) => {
    const nativeResult = JSON.parse(String(launch.content)) as {
      agentId: string
      content: { type: string; text: string }[]
    }
    return {
      launch,
      taskId: nativeResult.agentId,
      result: nativeResult.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n\n"),
      children: tools.filter(
        (row) => row.parent_tool_use_id === launch.tool_use_id,
      ),
    }
  })
  assert.deepEqual(
    owners.map((owner) => owner.children.length),
    [46, 51],
  )
  const { page, context, errors } = await setup({
    rows: fixture.messages.map((row, index) => ({
      ...row,
      ordinal: index + 1,
    })),
    pageSize: 100,
    olderHold: true,
  })
  try {
    const history = page.getByRole("log", {
      name: "Conversation history",
      exact: true,
    })
    await expect.poll(() => historyRequests).toEqual([null, 34])
    await expect(
      history.locator("[data-agent-run][data-call-count='97']"),
    ).toHaveCount(1)
    await expect(history.locator("[data-agent-task-result]")).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    holdOlder = false
    release()
    await expect.poll(() => olderRequestsActive).toBe(0)
    await expect(
      history.locator("[data-agent-run][data-call-count='97']"),
    ).toHaveCount(0)
    for (const owner of owners) {
      const task = history.locator(`[data-task-id='${owner.taskId}']`)
      await expect(task).toHaveAttribute("data-task-kind", "subagent")
      await expect(task).toHaveAttribute(
        "data-kind-source",
        "native-agent-tool-result",
      )
      await expect(
        task.locator(`[data-agent-task-step-count='${owner.children.length}']`),
      ).toHaveCount(1)
      await expect(
        task.locator(":scope > [data-agent-disclosure]"),
      ).toHaveAttribute("aria-expanded", "false")
      assert.equal(await task.getAttribute("data-task-type"), null)
    }
    await expect
      .poll(() =>
        history.evaluate(
          (element) =>
            element.scrollHeight - element.clientHeight - element.scrollTop,
        ),
      )
      .toBeLessThanOrEqual(2)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    assert.deepEqual(historyRequests, [null, 34])
    assert.equal(maxOlderRequestsActive, 1)
    await expect(history.locator("[data-agent-call-content]")).toHaveCount(0)
    await expect(history.locator("[data-agent-task-result]")).toHaveCount(0)
    console.info(
      "Native subagent prefill evidence",
      JSON.stringify({
        requests: historyRequests,
        childCounts: owners.map((owner) => owner.children.length),
        geometry: await history.evaluate((element) => ({
          top: element.scrollTop,
          height: element.scrollHeight,
          viewport: element.clientHeight,
        })),
      }),
    )

    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    for (const owner of owners) {
      const task = history.locator(`[data-task-id='${owner.taskId}']`)
      const trigger = task.locator(":scope > [data-agent-disclosure]")
      await openDisclosure(trigger)
      assert(
        await task.evaluate((element) => {
          const result = element.querySelector("[data-agent-task-result]")
          const activity = element.querySelector("[data-agent-task-execution]")
          return Boolean(
            result &&
              activity &&
              result.compareDocumentPosition(activity) &
                Node.DOCUMENT_POSITION_FOLLOWING,
          )
        }),
        "An available completed result must precede linked activity",
      )
      const calls = task.locator("[data-agent-call][data-tool-call-id]")
      const expectedIds = [owner.launch, ...owner.children]
        .map((row) => String(row.tool_use_id))
        .sort()
      await expect(calls).toHaveCount(expectedIds.length)
      assert.deepEqual(
        (
          await calls.evaluateAll((elements) =>
            elements.map(
              (element) => element.getAttribute("data-tool-call-id")!,
            ),
          )
        ).sort(),
        expectedIds,
      )
      const states = await calls
        .locator("[data-agent-call-trigger]")
        .evaluateAll((elements) =>
          elements.map((element) => element.getAttribute("aria-expanded")),
        )
      assert(
        states.every((state) => state === "false"),
        "Subagent expansion must keep each call manually closed",
      )
      await expect(task.locator("[data-agent-call-content]")).toHaveCount(0)
      const result = task.locator("[data-agent-task-result]")
      await expect(result).toHaveAttribute(
        "data-result-source",
        "native-agent-tool-result",
      )
      await expect(
        result.getByRole("heading", {
          name: owner.result.split("\n")[0].replace(/^#+\s*/, ""),
          exact: true,
        }),
      ).toBeVisible()
      await result
        .getByRole("button", { name: "Copy message", exact: true })
        .click()
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(owner.result)
      for (const other of owners.filter(
        (candidate) => candidate.taskId !== owner.taskId,
      )) {
        const otherTask = history.locator(`[data-task-id='${other.taskId}']`)
        await expect(otherTask.locator("[data-agent-task-result]")).toHaveCount(
          0,
        )
        await expect(
          task.locator(`[data-tool-call-id='${other.launch.tool_use_id}']`),
        ).toHaveCount(0)
      }
      await trigger.click()
      await expect(history.locator("[data-agent-task-result]")).toHaveCount(0)
      await expect(history.locator("[data-agent-call-content]")).toHaveCount(0)
    }
    assert.deepEqual(historyRequests, [null, 34])
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    holdOlder = false
    release()
    await context.close()
  }
})
