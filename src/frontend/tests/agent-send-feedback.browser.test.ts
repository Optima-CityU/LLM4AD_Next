import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const workspaceId = "11111111-2222-4333-8444-555555555555"
const otherWorkspaceId = "66666666-7777-4888-8999-aaaaaaaaaaaa"
const sessionId = `${workspaceId.replace(/-/g, "")}-formatting`
const root = fileURLToPath(new URL("..", import.meta.url))
type Command = { turn_id: string; text: string; [key: string]: unknown }
type Gate = { promise: Promise<void>; release: () => void }
type Row = { id: string; role: string; content: string; turn_id: string }
let browser: Browser
let server: ViteDevServer
let origin: string
let cacheDir: string
let rows: Row[] = []
let active: { turn_id: string; state: string } | null = null
let cursor = 0
let preparations = 0
let prepareHits = 0
let historyReads = 0
let postCalls: Command[] = []
let cancelCalls: string[] = []
let prepareGate: Gate | null = null
let postGate: Gate | null = null
let historyGate: Gate | null = null
let prepareStatus = 200
let postStatus = 202
let disconnectPost = false
let outcomeFailureStatus: number | null = null
const outcomes = new Map<
  string,
  {
    turn_id: string
    state: string
    withdrawn: boolean
    withdrawn_text: string | null
  }
>()
const gates = new Set<Gate>()
const streams = new Map<ServerResponse, string>()

function gate(): Gate {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  const result = { promise, release }
  gates.add(result)
  return result
}

function emit(event: Record<string, unknown>) {
  const frame = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    turn_id: active?.turn_id ?? "",
    ...event,
    seq: ++cursor,
  }
  for (const [response, session] of streams)
    if (session === sessionId)
      response.write(
        `id: ${cursor}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
      )
}

function accept(command: Command, echo = true) {
  if (!rows.some((row) => row.turn_id === command.turn_id))
    rows.push({
      id: command.turn_id,
      role: "user",
      content: command.text,
      turn_id: command.turn_id,
    })
  active = { turn_id: command.turn_id, state: "accepted" }
  outcomes.set(command.turn_id, {
    turn_id: command.turn_id,
    state: "accepted",
    withdrawn: false,
    withdrawn_text: null,
  })
  if (echo) {
    emit({ type: "message", message: rows[rows.length - 1] })
    emit({ type: "turn_started", state: "accepted" })
  }
}

function withdraw(command: Command) {
  rows = rows.filter((row) => row.turn_id !== command.turn_id)
  active = null
  outcomes.set(command.turn_id, {
    turn_id: command.turn_id,
    state: "cancelled",
    withdrawn: true,
    withdrawn_text: command.text,
  })
  emit({
    type: "turn_finished",
    turn_id: command.turn_id,
    state: "cancelled",
    withdrawn: true,
    withdrawn_text: command.text,
  })
}

async function bodyOf(request: AsyncIterable<Buffer>) {
  let raw = ""
  for await (const chunk of request) raw += chunk
  return raw ? JSON.parse(raw) : {}
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-send-feedback-"))
  const app = await transformWithEsbuild(
    `
      import React, {useEffect,useState} from 'react'
      import {createRoot} from 'react-dom/client'
      import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
      import Runtime from '@/components/Paper/PaperNativeRuntime'
      import {OpenAPI} from '@/client'
      import i18n from '@/i18n'
      import '@/index.css'
      OpenAPI.BASE=location.origin; OpenAPI.TOKEN='send-feedback-fixture';
      localStorage.setItem('access_token','send-feedback-fixture');
      i18n.changeLanguage('en');
      window.feedbackEvidence={accepted:[],cancelled:[],conversations:[],posts:[]};
      OpenAPI.interceptors.request.use(request=>{
        if(request.method==='POST'&&new URL(request.url,location.origin).pathname.endsWith('/agent/turns'))
          window.feedbackEvidence.posts.push(typeof request.data==='string'?JSON.parse(request.data):structuredClone(request.data));
        return request;
      });
      const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
      window.feedbackClient=client;
      function App(){
        const [props,setProps]=useState({workspaceId:'${workspaceId}',stage:'formatting',modelReady:true,prerequisiteReady:true,profileKey:'profile-a',artifactPaths:[],modelName:'Research model',modelProviderId:'provider-a',contextWindowTokens:131072,maxOutputTokens:32768,conversationPreferences:{reply_language:'auto',additional_guidance:''},conversationFirst:true,guidance:{title:'Research together',description:'Describe the next research step.',examples:[]}});
        useEffect(()=>{const update=e=>setProps(old=>({...old,...e.detail}));window.addEventListener('feedback-props',update);return()=>window.removeEventListener('feedback-props',update)},[]);
        return <QueryClientProvider client={client}><main style={{height:'100dvh',display:'flex',maxWidth:900,margin:'0 auto'}}><Runtime {...props} onConfigureModel={()=>{}} onConfigurePreferences={()=>{}} onRequestAccepted={id=>window.feedbackEvidence.accepted.push(id)} onRequestCancelled={id=>window.feedbackEvidence.cancelled.push(id)} onConversationState={value=>window.feedbackEvidence.conversations.push(value)} onOpenArtifact={()=>{}} /></main></QueryClientProvider>
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `,
    "agent-send-feedback-fixture.tsx",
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
        name: "agent-send-feedback-fixture",
        resolveId(id) {
          if (id === "virtual:send-feedback") return "\0send-feedback"
        },
        load(id) {
          if (id === "\0send-feedback") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            const url = new URL(request.url ?? "/", "http://localhost")
            if (url.pathname === "/send-feedback") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__send-feedback"></script></body></html>',
              )
              return
            }
            if (!url.pathname.startsWith("/api/")) {
              next()
              return
            }
            const json = (value: unknown, status = 200) => {
              response.statusCode = status
              response.setHeader("Content-Type", "application/json")
              response.end(JSON.stringify(value))
            }
            const session = url.searchParams.get("session_id") ?? sessionId
            const current = session === sessionId
            if (url.pathname.endsWith("/agent/events")) {
              response.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
              })
              response.write("event: connected\ndata: {}\n\n")
              streams.set(response, session)
              request.on("close", () => streams.delete(response))
              return
            }
            if (url.pathname.endsWith("/agent/messages")) {
              historyReads++
              if (historyGate) await historyGate.promise
              json({
                session_id: session,
                messages: current
                  ? rows.map((row, index) => ({ ordinal: index + 1, ...row }))
                  : [],
                active_turn: current ? active : null,
                runtime_status: null,
                interactions: [],
                cursor: current ? cursor : 0,
                history_revision: 0,
                has_more: false,
                before: null,
                legacy_draft: null,
              })
              return
            }
            if (url.pathname.endsWith("/agent/session")) {
              preparations++
              if (prepareGate) {
                prepareHits++
                await prepareGate.promise
              }
              json(
                prepareStatus === 200
                  ? { session_id: session }
                  : { detail: "Fixture preparation refused" },
                prepareStatus,
              )
              return
            }
            if (url.pathname.endsWith("/agent/turns")) {
              const command = (await bodyOf(request)) as Command
              postCalls.push(command)
              if (postGate) await postGate.promise
              if (disconnectPost) {
                // An empty response can be replayed transparently by Chromium.
                // Deliver headers before truncating the acknowledgement body.
                response.writeHead(202, {
                  "Content-Type": "application/json",
                  "Content-Length": "256",
                  Connection: "close",
                })
                response.write('{"turn_id":')
                response.socket?.end()
                return
              }
              if (postStatus !== 202) {
                json({ detail: "Fixture command refused" }, postStatus)
                return
              }
              if (!outcomes.has(command.turn_id)) accept(command)
              json(
                {
                  turn_id: command.turn_id,
                  state: outcomes.get(command.turn_id)!.state,
                  created: true,
                },
                202,
              )
              return
            }
            if (url.pathname.endsWith("/agent/cancel")) {
              const command = await bodyOf(request)
              cancelCalls.push(command.turn_id)
              if (active?.turn_id === command.turn_id) {
                active = { ...active, state: "cancelling" }
                outcomes.get(command.turn_id)!.state = "cancelling"
                emit({ type: "turn_cancelling" })
              }
              json({ cancelled: active?.turn_id === command.turn_id })
              return
            }
            if (url.pathname.includes("/agent/turns/")) {
              const outcome = outcomes.get(url.pathname.split("/").pop()!)
              if (outcomeFailureStatus)
                json(
                  { detail: "Optional outcome read unavailable" },
                  outcomeFailureStatus,
                )
              else if (outcome) json(outcome)
              else json({ detail: "No accepted turn in this fixture" }, 404)
              return
            }
            if (url.pathname.includes("providers")) {
              json({
                items: [
                  {
                    id: "provider-a",
                    name: "Research provider",
                    type: "anthropic",
                    model: "Research model",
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
  for (const pending of gates) pending.release()
  for (const stream of streams.keys()) stream.end()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function setup() {
  for (const pending of gates) pending.release()
  gates.clear()
  for (const stream of streams.keys()) stream.end()
  streams.clear()
  rows = []
  active = null
  cursor = 0
  preparations = 0
  prepareHits = 0
  historyReads = 0
  postCalls = []
  cancelCalls = []
  prepareGate = null
  postGate = null
  historyGate = null
  prepareStatus = 200
  postStatus = 202
  disconnectPost = false
  outcomeFailureStatus = null
  outcomes.clear()
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`${origin}/send-feedback`)
  await expect(page.getByTestId("agent-bridge")).toBeVisible()
  await expect.poll(() => preparations).toBeGreaterThan(0)
  await expect
    .poll(() => page.evaluate("window.feedbackClient.isFetching()"))
    .toBe(0)
  await expect.poll(() => streams.size).toBeGreaterThan(0)
  return {
    page,
    context,
    errors,
    input: page.getByRole("textbox", { name: "Message", exact: true }),
  }
}

async function props(page: Page, detail: Record<string, unknown>) {
  await page.evaluate(
    (value) =>
      window.dispatchEvent(
        new CustomEvent("feedback-props", { detail: value }),
      ),
    detail,
  )
}

const pending = (page: Page) => page.locator("[data-agent-pending-turn]")
const userRows = (page: Page) =>
  page.locator(".agent-message[data-role='user']")
const send = (page: Page) =>
  page.getByRole("button", { name: "Send message", exact: true })
const stop = (page: Page) =>
  page.getByRole("button", { name: "Stop response", exact: true })
const logicalPosts = (page: Page): Promise<Command[]> =>
  page.evaluate("window.feedbackEvidence.posts")

const layoutRequest = {
  id: "proposal-guide:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  prompt: "Review this version",
  layoutSourceVersionId: "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
}

test("layout protection survives preparation, a lost acknowledgement, reload and explicit Retry", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Keep this independent draft")
    prepareGate = gate()
    disconnectPost = true
    await props(page, { pendingRequest: layoutRequest })
    await expect.poll(() => prepareHits).toBe(1)
    await props(page, {
      pendingRequest: {
        ...layoutRequest,
        layoutSourceVersionId: "cccccccc-dddd-4eee-8fff-aaaaaaaaaaaa",
      },
    })
    prepareGate.release()
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    const original = {
      turn_id: postCalls[0].turn_id,
      text: layoutRequest.prompt,
      layout_source_version_id: layoutRequest.layoutSourceVersionId,
    }
    assert.deepEqual(postCalls, [original])
    disconnectPost = false
    await page.reload()
    const retry = page.getByRole("button", { name: "Retry", exact: true })
    await expect(retry).toBeVisible()
    await expect(input).toHaveValue("Keep this independent draft")
    assert.equal(postCalls.length, 1)
    await retry.click()
    await expect.poll(() => rows.length).toBe(1)
    assert.deepEqual(postCalls, [original, original])
    await expect(input).toHaveValue("Keep this independent draft")
  } finally {
    prepareGate?.release()
    await context.close()
  }
})

test("layout protection follows a stopped unsent draft through reload and an unchanged resend", async () => {
  const { page, context, input } = await setup()
  try {
    prepareGate = gate()
    await props(page, { pendingRequest: layoutRequest })
    await expect.poll(() => prepareHits).toBe(1)
    await stop(page).click()
    await expect(input).toHaveValue(layoutRequest.prompt)
    prepareGate.release()
    await page.reload()
    await expect(input).toHaveValue(layoutRequest.prompt)
    assert.equal(postCalls.length, 0)
    await send(page).click()
    await expect.poll(() => rows.length).toBe(1)
    assert.deepEqual(postCalls, [
      {
        turn_id: postCalls[0].turn_id,
        text: layoutRequest.prompt,
        layout_source_version_id: layoutRequest.layoutSourceVersionId,
      },
    ])
    await stop(page).click()
    await expect.poll(() => cancelCalls).toEqual([postCalls[0].turn_id])
    withdraw(postCalls[0])
    await expect(input).toHaveValue(layoutRequest.prompt)
    await input.clear()
    await input.fill(layoutRequest.prompt)
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(2)
    assert.deepEqual(postCalls[1], {
      turn_id: postCalls[1].turn_id,
      text: layoutRequest.prompt,
    })
  } finally {
    prepareGate?.release()
    await context.close()
  }
})

test("layout protection releases the queued action once when its unconfirmed Retry is accepted", async () => {
  const { page, context } = await setup()
  try {
    disconnectPost = true
    await props(page, { pendingRequest: layoutRequest })
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    assert.deepEqual(
      await page.evaluate("window.feedbackEvidence.accepted"),
      [],
    )
    disconnectPost = false
    await page.getByRole("button", { name: "Retry", exact: true }).click()
    await expect.poll(() => rows.length).toBe(1)
    assert.equal(postCalls.length, 2)
    assert.deepEqual(postCalls[1], postCalls[0])
    await expect
      .poll(() => page.evaluate("window.feedbackEvidence.accepted"))
      .toEqual([layoutRequest.id])
    assert.deepEqual(
      await page.evaluate("window.feedbackEvidence.cancelled"),
      [],
    )
  } finally {
    await context.close()
  }
})

test("layout protection settles a late server acceptance once without replaying the action", async () => {
  const { page, context } = await setup()
  try {
    disconnectPost = true
    await props(page, { pendingRequest: layoutRequest })
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    accept(postCalls[0])
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    assert.deepEqual(await page.evaluate("window.feedbackEvidence.accepted"), [
      layoutRequest.id,
    ])
    assert.equal(postCalls.length, 1)
    assert.equal(cancelCalls.length, 0)
  } finally {
    await context.close()
  }
})

test("layout protection retains the refused revision without blocking a later ordinary request", async () => {
  const { page, context, input } = await setup()
  try {
    postStatus = 409
    await props(page, { pendingRequest: layoutRequest })
    await expect(input).toHaveValue(layoutRequest.prompt)
    assert.deepEqual(await page.evaluate("window.feedbackEvidence.cancelled"), [
      layoutRequest.id,
    ])
    postStatus = 202
    await props(page, {
      pendingRequest: {
        id: "proposal-guide:discuss",
        prompt: layoutRequest.prompt,
      },
    })
    await expect.poll(() => rows.length).toBe(1)
    assert.deepEqual(postCalls[1], {
      turn_id: postCalls[1].turn_id,
      text: layoutRequest.prompt,
    })
    await expect(input).toHaveValue(layoutRequest.prompt)
    withdraw(postCalls[1])
    await expect(send(page)).toBeEnabled()
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(3)
    assert.equal(
      postCalls[2].layout_source_version_id,
      layoutRequest.layoutSourceVersionId,
    )
  } finally {
    await context.close()
  }
})

test("layout protection is absent from an annotation batch with identical text", async () => {
  const { page, context } = await setup()
  try {
    const id = "dddddddd-eeee-4fff-8aaa-bbbbbbbbbbbb"
    await props(page, {
      pendingRequest: {
        id,
        kind: "annotation_batch",
        prompt: layoutRequest.prompt,
      },
    })
    await expect.poll(() => rows.length).toBe(1)
    assert.deepEqual(postCalls, [{ turn_id: id, text: layoutRequest.prompt }])
    await expect
      .poll(() => page.evaluate("window.feedbackEvidence.accepted"))
      .toEqual([id])
  } finally {
    await context.close()
  }
})

test("send feedback clears the composer and paints a pending row in the first update while preparation is held", async () => {
  const { page, context, input, errors } = await setup()
  try {
    prepareGate = gate()
    await input.fill("An immediate research question")
    const firstFrame = await page.evaluate(async () => {
      const action = document.querySelector<HTMLButtonElement>(
        ".agent-composer button[type='submit']",
      )!
      action.click()
      return await new Promise<{
        input?: string
        text?: string | null
        state?: string | null
        id?: string | null
      }>((resolve) =>
        requestAnimationFrame(() => {
          const row = document.querySelector("[data-agent-pending-turn]")
          resolve({
            input: document.querySelector<HTMLTextAreaElement>(
              ".agent-composer textarea",
            )?.value,
            text: row?.textContent,
            state: row?.getAttribute("data-agent-send-state"),
            id: row?.getAttribute("data-agent-pending-turn"),
          })
        }),
      )
    })
    assert.equal(firstFrame.input, "")
    assert.match(firstFrame.text ?? "", /An immediate research question/)
    assert.equal(firstFrame.state, "preparing")
    assert.match(firstFrame.id ?? "", /^[a-f0-9-]{36}$/)
    await expect.poll(() => prepareHits).toBe(1)
    await expect(pending(page)).toHaveCount(1)
    assert.equal(postCalls.length, 0)
    assert.equal(rows.length, 0)
    assert.equal(
      await page.evaluate("window.feedbackEvidence.accepted.length"),
      0,
    )
    assert.deepEqual(errors, [])
  } finally {
    prepareGate?.release()
    await context.close()
  }
})

test("send feedback remains pending through held HTTP acceptance and joins its SSE echo without replacing the row", async () => {
  const { page, context, input, errors } = await setup()
  try {
    postGate = gate()
    await input.fill("One stable user row")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    await expect(input).toHaveValue("")
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "sending",
    )
    const command = postCalls[0]
    await expect(pending(page)).toHaveAttribute(
      "data-agent-pending-turn",
      command.turn_id,
    )
    const identity = await userRows(page).evaluate((element) => {
      ;(window as any).feedbackOriginalRow = element
      return element.closest("[data-agent-row]")?.getAttribute("data-agent-row")
    })
    assert.ok(identity)
    accept(command)
    await expect(userRows(page)).toHaveCount(1)
    await expect(pending(page)).toHaveCount(0)
    assert.equal(
      await userRows(page).evaluate(
        (element) => element === (window as any).feedbackOriginalRow,
      ),
      true,
    )
    assert.equal(
      await userRows(page).evaluate((element) =>
        element.closest("[data-agent-row]")?.getAttribute("data-agent-row"),
      ),
      identity,
    )
    await input.fill("A newer follow-up while acknowledgement waits")
    postGate.release()
    await expect(input).toHaveValue(
      "A newer follow-up while acknowledgement waits",
    )
    await expect(userRows(page)).toHaveCount(1)
    assert.equal(postCalls.length, 1)
    assert.deepEqual(errors, [])
  } finally {
    postGate?.release()
    await context.close()
  }
})

test("send feedback Stop cancels an SSE-confirmed turn before its held HTTP acknowledgement is released", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    await input.fill("Stop a server-confirmed turn without waiting for HTTP")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    const original = { ...postCalls[0] }
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "sending",
    )
    accept(original)
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    await stop(page).click()
    await expect.poll(() => cancelCalls).toEqual([original.turn_id])
    await expect(input).toHaveValue("")
    assert.equal(postCalls.length, 1)
    assert.deepEqual(await logicalPosts(page), [original])
    const acknowledgement = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/agent/turns") &&
        response.request().method() === "POST" &&
        response.status() === 202,
    )
    postGate.release()
    await acknowledgement
    await expect(page.locator("[data-agent-activity='stopping']")).toBeVisible()
    assert.deepEqual(cancelCalls, [original.turn_id])
    withdraw(original)
    await expect(input).toHaveValue(original.text)
    await expect(userRows(page)).toHaveCount(0)
    await expect(pending(page)).toHaveCount(0)
    assert.deepEqual(cancelCalls, [original.turn_id])
    assert.equal(postCalls.length, 1)
  } finally {
    postGate?.release()
    await context.close()
  }
})

test("send feedback reload cannot downgrade accepted ownership when the optional outcome read fails", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("This request has a confirmed HTTP acknowledgement")
    const acknowledgement = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith("/agent/turns") &&
        response.request().method() === "POST" &&
        response.status() === 202,
    )
    await send(page).click()
    await acknowledgement
    await expect.poll(() => postCalls.length).toBe(1)
    const original = { ...postCalls[0] }
    await expect(pending(page)).toHaveCount(0)
    await expect(input).toHaveValue("")
    await expect
      .poll(() =>
        page.evaluate((turnId) => {
          const entries = JSON.parse(
            sessionStorage.getItem(
              "llm4ad:agent-pending-turns:11111111-2222-4333-8444-555555555555:11111111222243338444555555555555-formatting",
            ) ?? "[]",
          )
          return entries.find(([id]: [string, unknown]) => id === turnId)?.[1]
            .delivery
        }, original.turn_id),
      )
      .toBe("accepted")
    await input.fill("Keep my next draft across optional recovery failure")
    outcomeFailureStatus = 503
    const failedOutcome = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith(
          `/agent/turns/${original.turn_id}`,
        ) &&
        response.request().method() === "GET" &&
        response.status() === 503,
    )
    await page.reload()
    await (await failedOutcome).finished()
    await expect(
      page.locator(`[data-message-id='${original.turn_id}']`),
    ).toContainText(original.text)
    await expect(stop(page)).toBeVisible()
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0)
    await expect(input).toHaveValue(
      "Keep my next draft across optional recovery failure",
    )
    assert.equal(postCalls.length, 1)
    assert.deepEqual(await logicalPosts(page), [])
    assert.equal(rows.length, 1)
    assert.equal(active?.turn_id, original.turn_id)
    assert.equal(cancelCalls.length, 0)
  } finally {
    await context.close()
  }
})

test("send feedback reconciles a lost HTTP acknowledgement from authoritative GET without resending", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    disconnectPost = true
    await input.fill("Accepted despite a lost acknowledgement")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    await expect(input).toHaveValue("")
    const before = historyReads
    accept(postCalls[0], false)
    postGate.release()
    await expect.poll(() => historyReads).toBeGreaterThan(before)
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    await expect(userRows(page)).toContainText(postCalls[0].text)
    assert.deepEqual(await logicalPosts(page), [postCalls[0]])
    assert.equal(postCalls.length, 1)
    assert.equal(rows.length, 1)
    await expect(input).toHaveValue("")
  } finally {
    postGate?.release()
    await context.close()
  }
})

test("send feedback cannot use its optimistic row as acknowledgement when delivery and authoritative history are unconfirmed", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    disconnectPost = true
    const requestId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    await props(page, {
      pendingRequest: { id: requestId, prompt: "No server evidence yet" },
    })
    await expect.poll(() => postCalls.length).toBe(1)
    const before = historyReads
    postGate.release()
    await expect.poll(() => historyReads).toBeGreaterThan(before)
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    assert.equal(rows.length, 0)
    assert.equal(active, null)
    assert.equal(
      await page.evaluate("window.feedbackEvidence.accepted.length"),
      0,
    )
    assert.deepEqual(await logicalPosts(page), [postCalls[0]])
    assert.equal(postCalls.length, 1)
    await expect(page.locator("[data-runtime-phase]")).toHaveCount(0)
    await expect(input).toHaveValue("")
    emit({ type: "runtime_status", runtime_status: null })
    await page.reload()
    await expect(page.getByTestId("agent-bridge")).toBeVisible()
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    await expect(pending(page)).toHaveAttribute(
      "data-agent-pending-turn",
      requestId,
    )
    await expect(userRows(page)).toHaveCount(1)
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible()
    assert.equal(rows.length, 0)
    assert.equal(
      await page.evaluate("window.feedbackEvidence.accepted.length"),
      0,
    )
    assert.equal(postCalls.length, 1)
    assert.deepEqual(await logicalPosts(page), [])
    await expect(page.locator("[data-runtime-phase]")).toHaveCount(0)
  } finally {
    postGate?.release()
    await context.close()
  }
})

test("send feedback retries unconfirmed delivery only on explicit Retry with the original turn ID and keeps a newer composer draft", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    disconnectPost = true
    await input.fill("Retry this exact original request")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    await expect(input).toHaveValue("")
    const original = { ...postCalls[0] }
    const before = historyReads
    postGate.release()
    await expect.poll(() => historyReads).toBeGreaterThan(before)
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    await expect(pending(page)).toHaveAttribute(
      "data-agent-pending-turn",
      original.turn_id,
    )
    await input.fill("My newer draft is independent of Retry")
    await input.press("Enter")
    await page.locator("form.agent-composer").evaluate((form) => {
      ;(form as HTMLFormElement).requestSubmit()
    })
    assert.equal(postCalls.length, 1)
    disconnectPost = false
    postGate = gate()
    await page.getByRole("button", { name: "Retry", exact: true }).click()
    await expect.poll(() => postCalls.length).toBe(2)
    assert.deepEqual(postCalls[1], original)
    await expect(input).toHaveValue("My newer draft is independent of Retry")
    await expect(userRows(page)).toHaveCount(1)
    postGate.release()
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    await expect(userRows(page)).toContainText(original.text)
    await expect(input).toHaveValue("My newer draft is independent of Retry")
    assert.equal(rows.length, 1)
    assert.equal(postCalls.length, 2)
    assert.deepEqual(await logicalPosts(page), [original, original])
  } finally {
    postGate?.release()
    await context.close()
  }
})

test("send feedback guards repeated same-tick submit while preserving text typed into the cleared composer", async () => {
  const { page, context, input } = await setup()
  try {
    prepareGate = gate()
    await input.fill("Send only once in this event batch")
    await page.locator("form.agent-composer").evaluate((form) => {
      ;(form as HTMLFormElement).requestSubmit()
      ;(form as HTMLFormElement).requestSubmit()
    })
    await expect.poll(() => prepareHits).toBe(1)
    await expect(input).toHaveValue("")
    await expect(pending(page)).toHaveCount(1)
    postGate = gate()
    prepareGate.release()
    await expect.poll(() => postCalls.length).toBe(1)
    await input.fill("Do not send this newer draft yet")
    await input.press("Enter")
    await page.locator("form.agent-composer").evaluate((form) => {
      ;(form as HTMLFormElement).requestSubmit()
    })
    assert.equal(postCalls.length, 1)
    await expect(input).toHaveValue("Do not send this newer draft yet")
    postGate.release()
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(1)
    await expect(input).toHaveValue("Do not send this newer draft yet")
    assert.equal(rows[0].content, "Send only once in this event batch")
    assert.equal(postCalls.length, 1)
  } finally {
    prepareGate?.release()
    postGate?.release()
    await context.close()
  }
})

test("send feedback Stop during an unconfirmed Retry preparation preserves the original unknown delivery", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    disconnectPost = true
    await input.fill("The original request may already have arrived")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    const original = { ...postCalls[0] }
    postGate.release()
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    await expect(input).toHaveValue("")
    prepareGate = gate()
    await page.getByRole("button", { name: "Retry", exact: true }).click()
    await expect.poll(() => prepareHits).toBe(1)
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "preparing",
    )
    await stop(page).click()
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    await expect(pending(page)).toHaveAttribute(
      "data-agent-pending-turn",
      original.turn_id,
    )
    await expect(input).toHaveValue("")
    await expect(pending(page)).toContainText(original.text)
    prepareGate.release()
    await expect
      .poll(() => page.evaluate("window.feedbackClient.isFetching()"))
      .toBe(0)
    await expect(
      page.getByRole("button", { name: "Retry", exact: true }),
    ).toBeVisible()
    await expect(input).toHaveValue("")
    assert.deepEqual(await logicalPosts(page), [original])
    assert.equal(postCalls.length, 1)
    assert.equal(cancelCalls.length, 0)
    assert.equal(rows.length, 0)
  } finally {
    prepareGate?.release()
    postGate?.release()
    await context.close()
  }
})

test("send feedback retains Stop through unknown delivery and cancels only its exact late-confirmed turn once", async () => {
  const { page, context, input } = await setup()
  try {
    postGate = gate()
    disconnectPost = true
    await input.fill("Cancel this request if delivery is later confirmed")
    await send(page).click()
    await expect.poll(() => postCalls.length).toBe(1)
    const original = { ...postCalls[0] }
    await expect(input).toHaveValue("")
    await stop(page).click()
    assert.equal(cancelCalls.length, 0)
    postGate.release()
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "unconfirmed",
    )
    await expect(input).toHaveValue("")
    const foreignId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
    emit({ type: "turn_started", turn_id: foreignId, state: "accepted" })
    await expect(stop(page)).toBeVisible()
    assert.equal(cancelCalls.length, 0)
    accept(original)
    await expect.poll(() => cancelCalls).toEqual([original.turn_id])
    await expect(pending(page)).toHaveCount(0)
    emit({ type: "message", turn_id: original.turn_id, message: rows[0] })
    emit({ type: "turn_cancelling", turn_id: original.turn_id })
    await expect(page.locator("[data-agent-activity='stopping']")).toBeVisible()
    assert.deepEqual(cancelCalls, [original.turn_id])
    withdraw(original)
    await expect(input).toHaveValue(original.text)
    await expect(userRows(page)).toHaveCount(0)
    assert.deepEqual(await logicalPosts(page), [original])
    assert.equal(postCalls.length, 1)
    assert.deepEqual(cancelCalls, [original.turn_id])
  } finally {
    postGate?.release()
    await context.close()
  }
})

for (const newer of [null, "My next unsent draft", ""] as const) {
  test(`send feedback removes a refused pending row and ${newer === null ? "restores the unchanged cleared draft" : newer ? "preserves newer typing" : "respects an intentionally cleared newer draft"}`, async () => {
    const { page, context, input } = await setup()
    try {
      postGate = gate()
      postStatus = 422
      await input.fill("A definitely refused request")
      await send(page).click()
      await expect.poll(() => postCalls.length).toBe(1)
      await expect(input).toHaveValue("")
      await expect(pending(page)).toHaveCount(1)
      if (newer !== null) {
        await input.fill("My next unsent draft")
        await input.fill(newer)
      }
      postGate.release()
      await expect(pending(page)).toHaveCount(0)
      await expect(input).toHaveValue(newer ?? "A definitely refused request")
      if (newer === "") await expect(send(page)).toBeDisabled()
      else await expect(send(page)).toBeEnabled()
      assert.equal(rows.length, 0)
      assert.equal(postCalls.length, 1)
      await page.reload()
      await expect(input).toHaveValue(newer ?? "A definitely refused request")
      assert.equal(postCalls.length, 1)
    } finally {
      postGate?.release()
      await context.close()
    }
  })
}

test("send feedback rolls back a definite preparation failure without posting a turn", async () => {
  const { page, context, input } = await setup()
  try {
    prepareGate = gate()
    prepareStatus = 403
    await input.fill("Restore after failed preparation")
    await send(page).click()
    await expect.poll(() => prepareHits).toBe(1)
    await expect(input).toHaveValue("")
    await expect(pending(page)).toHaveCount(1)
    prepareGate.release()
    await expect(pending(page)).toHaveCount(0)
    await expect(input).toHaveValue("Restore after failed preparation")
    assert.equal(postCalls.length, 0)
    assert.equal(cancelCalls.length, 0)
  } finally {
    prepareGate?.release()
    await context.close()
  }
})

for (const newer of [null, "Keep typing while preparing", ""] as const) {
  test(`send feedback cancels preflight exactly once and ${newer === null ? "restores its original draft" : newer ? "protects a newer draft" : "respects an intentionally cleared newer draft"}`, async () => {
    const { page, context, input } = await setup()
    try {
      prepareGate = gate()
      await input.fill("Stop before HTTP acceptance")
      await send(page).click()
      await expect.poll(() => prepareHits).toBe(1)
      await expect(input).toHaveValue("")
      await expect(pending(page)).toHaveCount(1)
      if (newer !== null) {
        await input.fill("Keep typing while preparing")
        await input.fill(newer)
      }
      await stop(page).click()
      await expect(pending(page)).toHaveCount(0)
      await expect(input).toHaveValue(newer ?? "Stop before HTTP acceptance")
      await input.fill(
        "Typing after cancellation must survive late preparation",
      )
      prepareGate.release()
      await expect
        .poll(() => page.evaluate("window.feedbackClient.isFetching()"))
        .toBe(0)
      await expect(send(page)).toBeEnabled()
      assert.equal(postCalls.length, 0)
      assert.equal(cancelCalls.length, 0)
      await expect(input).toHaveValue(
        "Typing after cancellation must survive late preparation",
      )
      assert.equal(postCalls.length, 0)
    } finally {
      prepareGate?.release()
      await context.close()
    }
  })
}

test("send feedback restores an accepted early withdrawal to its owning draft without duplicating the user row", async () => {
  const { page, context, input } = await setup()
  try {
    await input.fill("Withdraw only my accepted request")
    await send(page).click()
    await expect.poll(() => rows.length).toBe(1)
    await expect(input).toHaveValue("")
    await expect(userRows(page)).toHaveCount(1)
    await stop(page).click()
    await expect.poll(() => cancelCalls.length).toBe(1)
    withdraw(postCalls[0])
    await expect(userRows(page)).toHaveCount(0)
    await expect(input).toHaveValue("Withdraw only my accepted request")
    withdraw(postCalls[0])
    await input.fill("A later draft wins over repeated withdrawal")
    withdraw(postCalls[0])
    await expect(input).toHaveValue(
      "A later draft wins over repeated withdrawal",
    )
    assert.equal(postCalls.length, 1)
    assert.deepEqual(cancelCalls, [postCalls[0].turn_id])
  } finally {
    await context.close()
  }
})

test("send feedback is session scoped when a held preparation finishes after switching workspaces", async () => {
  const { page, context, input } = await setup()
  try {
    prepareGate = gate()
    await input.fill("An unsent request in workspace A")
    await send(page).click()
    await expect.poll(() => prepareHits).toBe(1)
    await expect(input).toHaveValue("")
    await expect(pending(page)).toHaveCount(1)
    await props(page, { workspaceId: otherWorkspaceId })
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(0)
    await input.fill("Workspace B draft")
    prepareGate.release()
    await expect(input).toHaveValue("Workspace B draft")
    assert.equal(postCalls.length, 0)
    assert.equal(cancelCalls.length, 0)
  } finally {
    prepareGate?.release()
    await context.close()
  }
})

test("send feedback reload restores a known-unsent preparation after a 404 outcome without posting or replaying", async () => {
  const { page, context, input } = await setup()
  const heldPreparation = gate()
  try {
    prepareGate = heldPreparation
    await input.fill("Recover a request that never left preparation")
    await send(page).click()
    await expect.poll(() => prepareHits).toBe(1)
    await expect(input).toHaveValue("")
    await expect(pending(page)).toHaveAttribute(
      "data-agent-send-state",
      "preparing",
    )
    assert.equal(postCalls.length, 0)
    prepareGate = null
    await page.reload()
    await expect(input).toHaveValue(
      "Recover a request that never left preparation",
    )
    await expect(pending(page)).toHaveCount(0)
    await expect(userRows(page)).toHaveCount(0)
    heldPreparation.release()
    await expect
      .poll(() => page.evaluate("window.feedbackClient.isFetching()"))
      .toBe(0)
    await expect(send(page)).toBeEnabled()
    assert.equal(postCalls.length, 0)
    assert.equal(cancelCalls.length, 0)
    await page.reload()
    await expect(input).toHaveValue(
      "Recover a request that never left preparation",
    )
    await expect(pending(page)).toHaveCount(0)
    assert.equal(postCalls.length, 0)
  } finally {
    heldPreparation.release()
    await context.close()
  }
})
