import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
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
  // Mirror the durable server ordinal on normalized message events.
  const messageId =
    event.type === "message" &&
    event.message &&
    typeof event.message === "object"
      ? (event.message as Row).id
      : typeof event.message_id === "string"
        ? event.message_id
        : typeof event.tool_use_id === "string"
          ? event.tool_use_id
          : event.type === "agent_status" && typeof event.task_id === "string"
            ? `agent:${event.task_id}`
            : undefined
  const index = messages.findIndex((message) => message.id === messageId)
  const ordinal =
    event.ordinal ??
    (index >= 0 ? (messages[index].ordinal ?? index + 1) : undefined)
  const frame = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    turn_id: active?.turn_id ?? "",
    ...event,
    ...(ordinal === undefined ? {} : { ordinal }),
    seq: ++cursor,
  }
  for (const stream of streams)
    stream.write(
      `id: ${cursor}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
    )
}
async function bodyOf(request: AsyncIterable<Buffer>) {
  let raw = ""
  for await (const chunk of request) raw += chunk
  return raw ? JSON.parse(raw) : {}
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-reading-policy-"))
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
    "agent-reading-policy-fixture.tsx",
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

const readingTurn = "reading-policy-turn"
const rootScope = { turn_id: readingTurn, parent_tool_use_id: null }
const history = (page: Page) =>
  page.getByRole("log", { name: "Conversation history", exact: true })
const run = (page: Page) => page.locator("[data-agent-run]")
const runTrigger = (page: Page) => run(page).locator("[data-agent-run-trigger]")
const member = (page: Page, id: string) =>
  page.locator(`[data-agent-member='${id}']`)

function prefix(count = 20): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `reading-prefix-${index}`,
    role: "assistant",
    content: `Earlier observation ${index}.\n\n${"The original evidence stays available.\n\n".repeat(3)}`,
  }))
}

function toolRows(count = 64, running = true): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `reading-call-${index}`,
    tool_use_id: `reading-call-${index}`,
    role: "assistant",
    kind: "tool",
    tool_name: index % 2 ? "Glob" : "Read",
    input: { file_path: `synthetic-evidence-${index}.md` },
    content: `Complete synthetic evidence ${index}.`,
    status: running && index === count - 1 ? "running" : "completed",
    ...rootScope,
  }))
}

async function settleLayout(page: Page) {
  await expect
    .poll(() =>
      history(page).evaluate((element) =>
        Array.from(
          element.querySelectorAll('[data-slot="trace-collapsible-content"]'),
        ).some((content) =>
          content
            .getAnimations()
            .some((animation) => animation.playState === "running"),
        ),
      ),
    )
    .toBe(false)
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function wheelInsideRun(page: Page, steps = 6) {
  const bounds = (await history(page).boundingBox())!
  await page.mouse.move(bounds.x + 7, bounds.y + bounds.height / 2)
  for (let index = 0; index < steps; index++) {
    await page.mouse.wheel(0, -90)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
  }
}

async function readingAnchor(page: Page) {
  return history(page).evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    const candidate = Array.from(
      element.querySelectorAll<HTMLElement>("[data-agent-member]"),
    ).find((node) => {
      const rect = node.getBoundingClientRect()
      return (
        rect.height > 1 &&
        rect.top >= bounds.top + 2 &&
        rect.bottom <= bounds.bottom - 2
      )
    })
    if (!candidate)
      throw new Error(
        "The reader must be inside a real visible activity member",
      )
    return {
      id: candidate.dataset.agentMember!,
      messageId: candidate.dataset.messageId!,
      offset: candidate.getBoundingClientRect().top - bounds.top,
      top: element.scrollTop,
      range: element.scrollHeight - element.clientHeight,
    }
  })
}

async function expectAnchor(
  page: Page,
  anchor: Awaited<ReturnType<typeof readingAnchor>>,
) {
  const target = page.locator(`[data-message-id='${anchor.messageId}']`)
  await expect(target).toBeVisible()
  await expect
    .poll(async () =>
      Math.abs(
        (await target.evaluate(
          (element) => element.getBoundingClientRect().top,
        )) -
          (await history(page).boundingBox())!.y -
          anchor.offset,
      ),
    )
    .toBeLessThanOrEqual(2)
}

function completeCall(id = "reading-call-63") {
  const row = messages.find((message) => message.id === id)!
  row.status = "completed"
  emit({ type: "tool_end", ...row })
}

function appendCall(index: number) {
  const row = {
    id: `reading-call-${index}`,
    tool_use_id: `reading-call-${index}`,
    role: "assistant",
    kind: "tool",
    tool_name: "Read",
    input: { file_path: `synthetic-next-${index}.md` },
    content: "",
    status: "running",
    ...rootScope,
  }
  messages.push(row)
  emit({ type: "tool_start", ...row })
}

test("reading policy: a native auto-open 64-call run retains the reading member and offset when its final call completes", async () => {
  const { page, context, errors } = await setup({
    rows: [...prefix(), ...toolRows()],
    activity: { turn_id: readingTurn, state: "running" },
  })
  try {
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    await settleLayout(page)
    await wheelInsideRun(page)
    const anchor = await readingAnchor(page)
    assert.match(anchor.id, /^reading-call-/)
    completeCall()
    await expect(runTrigger(page)).toContainText("Completed")
    await settleLayout(page)
    await expectAnchor(page, anchor)
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    await expect
      .poll(() =>
        history(page).evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThanOrEqual(anchor.range - 2)
    assert(
      Math.abs(
        (await history(page).evaluate((element) => element.scrollTop)) -
          anchor.top,
      ) <= 2,
    )
    await wheelInsideRun(page, 3)
    const progressed = await member(page, anchor.id).evaluate(
      (element) => element.getBoundingClientRect().top,
    )
    assert(
      progressed - (await history(page).boundingBox())!.y >=
        anchor.offset + 200,
    )
    assert(
      (await history(page).evaluate((element) => element.scrollTop)) <
        anchor.top - 200,
    )
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("reading policy: a later adjacent running call does not reopen a settled accumulated run", async () => {
  const { page, context, errors } = await setup({
    rows: [...prefix(), ...toolRows(64, false)],
    activity: { turn_id: readingTurn, state: "running" },
  })
  try {
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "false")
    appendCall(64)
    await expect(runTrigger(page)).toContainText("65 tool calls")
    await expect(runTrigger(page)).toContainText("Running")
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "false")
    await settleLayout(page)
    await expect(run(page).locator("[data-agent-call]")).toHaveCount(0)
    assert.equal(
      messages.filter((message) => message.kind === "tool").length,
      65,
    )
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

async function openDisclosure(trigger: Locator) {
  await expect(trigger).toHaveCount(1)
  if ((await trigger.getAttribute("aria-expanded")) === "false")
    await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
}
const callTrigger = (page: Page, id: string) =>
  page.locator(`[data-tool-call-id='${id}'] [data-agent-call-trigger]`)
function finishReadingTurn() {
  active = null
  emit({
    type: "turn_finished",
    turn_id: readingTurn,
    state: "completed",
    withdrawn: false,
  })
}
async function atLatest(page: Page) {
  await expect
    .poll(() =>
      history(page).evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(2)
}

test("reading policy: Jump, End and Send release temporary protection while manual child choices survive", async () => {
  for (const action of ["jump", "end", "send"] as const) {
    const { page, context, input, errors } = await setup({
      rows: [...prefix(), ...toolRows()],
      activity: { turn_id: readingTurn, state: "running" },
    })
    try {
      await openDisclosure(callTrigger(page, "reading-call-0"))
      await openDisclosure(callTrigger(page, "reading-call-1"))
      await callTrigger(page, "reading-call-1").click()
      await expect(callTrigger(page, "reading-call-1")).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await history(page).press("End")
      await settleLayout(page)
      await wheelInsideRun(page)
      completeCall()
      await expect(runTrigger(page)).toContainText("Completed")
      await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
      finishReadingTurn()
      await expect(
        page.getByRole("button", { name: "Stop response", exact: true }),
      ).toHaveCount(0)
      if (action === "jump")
        await page
          .getByRole("button", { name: "Jump to latest", exact: true })
          .click()
      else if (action === "end") await history(page).press("End")
      else {
        await input.fill("A new question after leaving protected reading")
        await page
          .getByRole("button", { name: "Send message", exact: true })
          .click()
        await expect.poll(() => sends.length).toBe(1)
        await expect(input).toHaveValue("")
      }
      await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "false")
      await settleLayout(page)
      await atLatest(page)
      await openDisclosure(runTrigger(page))
      await expect(callTrigger(page, "reading-call-0")).toHaveAttribute(
        "aria-expanded",
        "true",
      )
      await expect(callTrigger(page, "reading-call-1")).toHaveAttribute(
        "aria-expanded",
        "false",
      )
      await expect(
        page.locator("[data-tool-call-id='reading-call-0']"),
      ).toContainText("Complete synthetic evidence 0.")
      assert.equal(sends.length, action === "send" ? 1 : 0)
      assert.equal(cancels.length, 0)
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
})

test("reading policy: reasoning and verified subagent contents remain at the reading offset after completion", async () => {
  for (const kind of ["reasoning", "subagent"] as const) {
    const thought: Row = {
      id: "reading-thought",
      role: "assistant",
      kind: "thinking",
      status: "running",
      content:
        "Detailed native reasoning remains available to the reader.\n\n".repeat(
          70,
        ),
      ...rootScope,
    }
    const task: Row = {
      id: "agent:reading-task",
      role: "assistant",
      kind: "agent",
      status: "running",
      task_id: "reading-task",
      task_type: "local_agent",
      tool_use_id: "reading-launch",
      content: "Inspect the original evidence",
      ...rootScope,
    }
    const taskRows: Row[] = [
      {
        id: "reading-launch",
        role: "assistant",
        kind: "tool",
        tool_name: "Agent",
        tool_use_id: "reading-launch",
        status: "running",
        input: { description: "Inspect original evidence" },
        ...rootScope,
      },
      task,
      ...toolRows(32, false).map((row, index) => ({
        ...row,
        id: `reading-task-child-${index}`,
        tool_use_id: `reading-task-child-${index}`,
        parent_tool_use_id: "reading-launch",
      })),
    ]
    const { page, context, errors } = await setup({
      rows: [...prefix(), ...(kind === "reasoning" ? [thought] : taskRows)],
      activity: { turn_id: readingTurn, state: "running" },
    })
    try {
      const activity = page.locator(
        `[data-agent-element-id='${kind === "reasoning" ? "reasoning:reading-thought" : "task:agent:reading-task"}']`,
      )
      const trigger = activity.locator("button[data-agent-disclosure]").first()
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      await settleLayout(page)
      await wheelInsideRun(page)
      const anchor =
        kind === "reasoning"
          ? await member(page, "reading-thought").evaluate((element) => {
              const viewport = element.closest<HTMLElement>("[role='log']")!
              return {
                id: "reading-thought",
                messageId: element.getAttribute("data-message-id")!,
                offset:
                  element.getBoundingClientRect().top -
                  viewport.getBoundingClientRect().top,
                top: viewport.scrollTop,
                range: viewport.scrollHeight - viewport.clientHeight,
              }
            })
          : await readingAnchor(page)
      if (kind === "reasoning") {
        thought.status = "completed"
        emit({ type: "message", message: thought })
        await expect(trigger).toContainText("Thought")
      } else {
        task.status = "completed"
        emit({
          type: "agent_status",
          task_id: "reading-task",
          task_type: "local_agent",
          tool_use_id: "reading-launch",
          status: "completed",
          description: task.content,
          ...rootScope,
        })
        await expect(trigger).toContainText("Completed")
      }
      await settleLayout(page)
      await expectAnchor(page, anchor)
      await expect(trigger).toHaveAttribute("aria-expanded", "true")
      assert.equal(sends.length, 0)
      assert.equal(cancels.length, 0)
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
})

test("reading policy: nested wheel reading protects its ancestor through root growth and completion without pausing outer follow", async () => {
  const rows = toolRows(),
    last = rows[rows.length - 1]
  last.content = "Long original nested evidence.\n".repeat(160)
  const { page, context, errors } = await setup({
    rows: [...prefix(), ...rows],
    activity: { turn_id: readingTurn, state: "running" },
  })
  try {
    await openDisclosure(callTrigger(page, String(last.id)))
    await history(page).press("End")
    await settleLayout(page)
    await atLatest(page)
    const output = page
      .locator(
        `[data-tool-call-id='${last.id}'] [data-slot='code-block-content']`,
      )
      .last()
    assert(
      await output.evaluate(
        (element) => element.scrollHeight > element.clientHeight,
      ),
    )
    await output.evaluate((element) => {
      element.scrollTop = 180
    })
    const box = (await output.boundingBox())!,
      viewport = (await history(page).boundingBox())!
    await page.mouse.move(
      box.x + 12,
      (Math.max(box.y, viewport.y) +
        Math.min(box.y + box.height, viewport.y + viewport.height)) /
        2,
    )
    await page.mouse.wheel(0, -60)
    await expect
      .poll(() => output.evaluate((element) => element.scrollTop))
      .toBeLessThan(180)
    const innerTop = await output.evaluate((element) => element.scrollTop)
    await output.evaluate((element) => {
      ;(window as any).readingOriginalInner = element
    })
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    const follow: Row = {
      id: "reading-root-follow",
      role: "assistant",
      content: "The root response keeps streaming.\n\n".repeat(30),
      ...rootScope,
    }
    messages.push(follow)
    emit({ type: "message", message: follow })
    await expect(
      page.locator("[data-message-id='reading-root-follow']"),
    ).toContainText("The root response keeps streaming.")
    await atLatest(page)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    const afterRootTop = await output.evaluate((element) => element.scrollTop)
    completeCall()
    await expect(runTrigger(page)).toContainText("Completed")
    await settleLayout(page)
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    await expect(member(page, String(last.id))).toHaveCount(1)
    console.info(
      "Nested reading geometry",
      JSON.stringify({
        captured: innerTop,
        afterRoot: afterRootTop,
        afterCompletion: await output.evaluate((element) => element.scrollTop),
        sameElement: await output.evaluate(
          (element) => element === (window as any).readingOriginalInner,
        ),
      }),
    )
    assert(
      Math.abs(
        (await output.evaluate((element) => element.scrollTop)) - innerTop,
      ) <= 2,
    )
    assert.equal(
      await output.evaluate(
        (element) => element === (window as any).readingOriginalInner,
      ),
      true,
    )
    await atLatest(page)
    await expect(
      page.getByRole("button", { name: "Jump to latest", exact: true }),
    ).toHaveCount(0)
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("reading policy: an explicitly opened leaf survives regrouping and manual closure retains a pending question draft", async () => {
  const interaction = {
    id: "reading-question",
    turn_id: readingTurn,
    tool_use_id: "reading-ask",
    tool_name: "AskUserQuestion",
    state: "pending",
    input: {
      questions: [
        {
          question: "Which evidence should be checked?",
          options: [
            { label: "Ablation", description: "Compare each component" },
            { label: "Baseline", description: "Compare the original method" },
          ],
          multiSelect: false,
        },
      ],
    },
  }
  const { page, context, errors } = await setup({
    rows: [...prefix(6), ...toolRows(1)],
    activity: { turn_id: readingTurn, state: "running" },
  })
  try {
    await expect(run(page)).toHaveCount(0)
    await openDisclosure(callTrigger(page, "reading-call-0"))
    appendCall(1)
    await expect(runTrigger(page)).toContainText("2 tool calls")
    await expect(callTrigger(page, "reading-call-0")).toHaveAttribute(
      "aria-expanded",
      "true",
    )
    completeCall("reading-call-0")
    completeCall("reading-call-1")
    await expect(runTrigger(page)).toContainText("Completed")
    await settleLayout(page)
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    await expect(
      page.locator("[data-tool-call-id='reading-call-0']"),
    ).toContainText("Complete synthetic evidence 0.")
    const ask = {
      id: "reading-ask",
      role: "assistant",
      kind: "tool",
      tool_use_id: "reading-ask",
      tool_name: "AskUserQuestion",
      status: "running",
      content: "",
      interaction,
      ...rootScope,
    }
    messages.push(ask)
    emit({ type: "message", message: ask })
    interactions = [interaction]
    emit({ type: "interaction", interaction })
    const question = page.locator("[data-interaction-id='reading-question']")
    await expect(question).toBeVisible()
    await question.getByLabel("Ablation", { exact: false }).check()
    await runTrigger(page).click()
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "false")
    await settleLayout(page)
    await expect(question).toBeVisible()
    await expect(
      question.getByLabel("Ablation", { exact: false }),
    ).toBeChecked()
    await expect(
      question.getByRole("button", { name: "Submit answer", exact: true }),
    ).toBeEnabled()
    appendCall(3)
    await expect(runTrigger(page)).toContainText("2 tool calls")
    await expect(
      page.locator("[data-tool-call-id='reading-call-3']"),
    ).toContainText("Running")
    assert.equal(
      messages.filter((message) => message.kind === "tool").length,
      4,
    )
    await history(page).press("End")
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "false")
    await expect(
      question.getByLabel("Ablation", { exact: false }),
    ).toBeChecked()
    await expect(question).toHaveAttribute("data-interaction-state", "pending")
    assert.equal(answers.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await context.close()
  }
})

test("reading policy: prepending an older page retains the protected member and exact offset through completion", async () => {
  const { page, context, errors } = await setup({
    rows: [...prefix(140), ...toolRows()],
    pageSize: 80,
    activity: { turn_id: readingTurn, state: "running" },
  })
  try {
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    await settleLayout(page)
    await wheelInsideRun(page)
    const anchor = await readingAnchor(page)
    const expectedBefore = messages.length - 80 + 1
    holdOlder = true
    await history(page)
      .getByRole("button", { name: "Load earlier messages", exact: true })
      .evaluate((element) => (element as HTMLButtonElement).click())
    await expect.poll(() => historyRequests.includes(expectedBefore)).toBe(true)
    await expect.poll(() => releases.length).toBe(1)
    completeCall()
    await expect(runTrigger(page)).toContainText("Completed")
    await expectAnchor(page, anchor)
    holdOlder = false
    release()
    await expect(
      page.getByText("Loading earlier messages…", { exact: true }),
    ).toHaveCount(0)
    await settleLayout(page)
    await expectAnchor(page, anchor)
    await expect(runTrigger(page)).toHaveAttribute("aria-expanded", "true")
    assert.equal(
      historyRequests.filter((value) => value === expectedBefore).length,
      1,
    )
    assert.equal(maxOlderRequestsActive, 1)
    assert.equal(sends.length, 0)
    assert.equal(cancels.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    holdOlder = false
    release()
    await context.close()
  }
})
