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

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceA = "11111111-2222-4333-8444-555555555555"
const workspaceB = "66666666-7777-4888-8999-000000000000"
const sessionId = (workspace: string) =>
  `${workspace.replace(/-/g, "")}-formatting`
type Reply = { status: number; detail?: unknown }
type Preparation = { actor: string; workspace: string; active: boolean }
type Turn = { turn_id: string; state: string }
type Workspace = {
  messages: Record<string, unknown>[]
  active: Turn | null
  cursor: number
  streams: Set<ServerResponse>
}
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
let prepare: (request: Preparation) => Reply | Promise<Reply>
let preparations: Preparation[] = []
let sends: {
  actor: string
  workspace: string
  body: Record<string, unknown>
}[] = []
let cancels = 0
const workspaces = new Map<string, Workspace>()
const contexts: Awaited<ReturnType<Browser["newContext"]>>[] = []
const releases: (() => void)[] = []
const typedConflict = {
  code: "CONFIGURATION_IN_PROGRESS",
  message: "Workspace model settings are being configured; retry shortly",
  retryable: true,
}
const success = { status: 200 }
const conflict = { status: 409, detail: typedConflict }
const legacyConflict = { status: 409, detail: typedConflict.message }
const genuineFailure = {
  status: 409,
  detail: "Research model provider is unavailable",
}

function workspace(id = workspaceA) {
  let value = workspaces.get(id)
  if (!value) {
    value = { messages: [], active: null, cursor: 0, streams: new Set() }
    workspaces.set(id, value)
  }
  return value
}
function emit(id: string, payload: Record<string, unknown>) {
  const state = workspace(id)
  const frame = {
    session_id: sessionId(id),
    turn_id: state.active?.turn_id ?? "",
    timestamp: "2026-12-08T07:01:19Z",
    ...payload,
    seq: ++state.cursor,
  }
  for (const stream of state.streams)
    stream.write(
      `id: ${frame.seq}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
    )
}
function activate(id = workspaceA, turnId = "active-turn") {
  workspace(id).active = { turn_id: turnId, state: "running" }
  emit(id, { type: "turn_started", state: "running" })
}
function gate() {
  const pending = Promise.withResolvers<Reply>()
  releases.push(() => pending.resolve(success))
  return pending
}
async function bodyOf(request: AsyncIterable<Buffer>) {
  let text = ""
  for await (const chunk of request) text += chunk
  return text ? JSON.parse(text) : {}
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-prepare-ui-"))
  const app = await transformWithEsbuild(
    `
    import React,{useEffect,useState} from 'react'
    import {createRoot} from 'react-dom/client'
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
    import Runtime from '@/components/Paper/PaperNativeRuntime'
    import {OpenAPI} from '@/client'
    import i18n from '@/i18n'
    import '@/index.css'
    const actor=new URLSearchParams(location.search).get('actor') || 'observer';
    OpenAPI.BASE=location.origin;OpenAPI.TOKEN=actor;localStorage.setItem('access_token',actor);i18n.changeLanguage('en');
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    window.prepareQueries=()=>client.getQueryCache().getAll().filter(q=>q.queryKey[0]==='paper-runtime-session' && q.getObserversCount()>0).map(q=>({key:q.queryKey,status:q.state.status,fetchStatus:q.state.fetchStatus}));
    function App(){
      const [props,setProps]=useState({workspaceId:'${workspaceA}',stage:'formatting',modelReady:true,prerequisiteReady:true,profileKey:'old-binding',artifactPaths:[],modelName:'Original model',modelProviderId:'provider-a',contextWindowTokens:128000,maxOutputTokens:16000,conversationPreferences:{reply_language:'auto',additional_guidance:''}});
      useEffect(()=>{const update=e=>setProps(old=>({...old,...e.detail}));window.addEventListener('prepare-props',update);return()=>window.removeEventListener('prepare-props',update)},[]);
      return <QueryClientProvider client={client}><main style={{height:'100dvh',display:'flex',maxWidth:900,margin:'0 auto'}}><Runtime {...props} onConfigureModel={()=>{}} onConfigurePreferences={()=>{}} onOpenArtifact={()=>{}}/></main></QueryClientProvider>
    }
    createRoot(document.getElementById('root')).render(<App/>);
    `,
    "paper-runtime-prepare-fixture.tsx",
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
        name: "paper-runtime-prepare-fixture",
        resolveId(id) {
          if (id === "virtual:prepare-ui") return "\0prepare-ui"
        },
        load(id) {
          if (id === "\0prepare-ui") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            const url = new URL(request.url ?? "/", "http://localhost")
            if (url.pathname === "/prepare-ui") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__prepare-ui"></script></body></html>',
              )
              return
            }
            if (!url.pathname.startsWith("/api/")) return next()
            const json = (value: unknown, status = 200) => {
              response.statusCode = status
              response.setHeader("Content-Type", "application/json")
              response.end(JSON.stringify(value))
            }
            if (url.pathname.includes("providers")) {
              json({
                items: [
                  {
                    id: "provider-a",
                    name: "Research provider",
                    type: "anthropic",
                    model: "Original model;New model",
                  },
                ],
                count: 1,
              })
              return
            }
            const match = url.pathname.match(
              /\/workspaces\/([^/]+)\/agent\/(.+)/,
            )
            if (!match) return json({})
            const [, id, action] = match
            const state = workspace(id)
            const actor = String(request.headers.authorization ?? "").replace(
              /^Bearer /,
              "",
            )
            if (action === "session") {
              const entry = { actor, workspace: id, active: !!state.active }
              preparations.push(entry)
              const reply = await prepare(entry)
              json(
                reply.status === 200
                  ? {
                      session_id: sessionId(id),
                      runtime_url: "/agent",
                      run_id: id,
                    }
                  : { detail: reply.detail },
                reply.status,
              )
            } else if (action === "messages") {
              json({
                session_id: sessionId(id),
                messages: state.messages,
                active_turn: state.active,
                interactions: [],
                cursor: state.cursor,
                history_revision: 0,
                has_more: false,
                before: null,
              })
            } else if (action === "events") {
              response.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
              })
              response.write("event: connected\ndata: {}\n\n")
              state.streams.add(response)
              request.on("close", () => state.streams.delete(response))
            } else if (action === "turns" && request.method === "POST") {
              const body = await bodyOf(request)
              sends.push({ actor, workspace: id, body })
              const message = {
                id: body.turn_id,
                turn_id: body.turn_id,
                ordinal: state.messages.length + 1,
                role: "user",
                content: body.text,
              }
              state.messages.push(message)
              activate(id, body.turn_id)
              emit(id, { type: "message", message })
              json({ turn_id: body.turn_id, state: "accepted", created: true })
            } else if (action === "cancel") {
              cancels++
              json({ cancelled: true })
            } else json({})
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
  await reset()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function reset() {
  for (const release of releases.splice(0)) release()
  for (const state of workspaces.values())
    for (const stream of state.streams) stream.end()
  await Promise.all(contexts.splice(0).map((context) => context.close()))
  workspaces.clear()
  preparations = []
  sends = []
  cancels = 0
  prepare = () => success
}
async function open(
  actor = "observer",
  viewport = { width: 1280, height: 720 },
) {
  const context = await browser.newContext({
    viewport,
    isMobile: viewport.width < 480,
    hasTouch: viewport.width < 480,
  })
  contexts.push(context)
  const page = await context.newPage()
  await page.goto(`${origin}/prepare-ui?actor=${actor}`)
  await expect(page.getByTestId("agent-bridge")).toBeVisible()
  await expect.poll(() => workspace().streams.size).toBeGreaterThan(0)
  return page
}
const input = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true })
const notice = (page: Page) =>
  page.getByRole("alert", {
    name: "Could not prepare the assistant",
    exact: true,
  })
async function props(page: Page, detail: Record<string, unknown>) {
  await page.evaluate(
    (value) =>
      window.dispatchEvent(new CustomEvent("prepare-props", { detail: value })),
    detail,
  )
}
async function settled(page: Page, status: "success" | "error") {
  await expect
    .poll(() =>
      page.evaluate(
        "window.prepareQueries().map(q=>q.status+':'+q.fetchStatus).join(',')",
      ),
    )
    .toBe(`${status}:idle`)
}

test("observer's failed new-binding preparation clears only after successful active read-only reattachment", async () => {
  await reset()
  const owner = await open("owner")
  const observer = await open()
  await settled(owner, "success")
  await settled(observer, "success")
  await input(observer).fill("Observer's unsent draft")
  const attachment = gate()
  prepare = (entry) =>
    entry.actor === "owner"
      ? success
      : entry.active
        ? attachment.promise
        : conflict
  const newBinding = { profileKey: "new-binding", modelName: "New model" }
  await props(owner, newBinding)
  await props(observer, newBinding)
  await settled(owner, "success")
  await settled(observer, "error")
  await expect(notice(observer)).toBeVisible()
  await input(owner).fill("Owner's one explicit send")
  await owner.getByRole("button", { name: "Send message", exact: true }).click()
  await expect
    .poll(
      () =>
        preparations.filter(
          (entry) => entry.actor === "observer" && entry.active,
        ).length,
    )
    .toBe(1)
  const message = {
    id: "live-thinking",
    ordinal: 2,
    role: "assistant",
    kind: "thinking",
    status: "running",
    turn_id: workspace().active!.turn_id,
    content: "Thinking while observer preparation recovers",
  }
  workspace().messages.push(message)
  emit(workspaceA, { type: "message", message })
  await expect(observer.getByText("Thinking", { exact: true })).toBeVisible()
  await expect(notice(observer)).toBeVisible()
  await input(observer).fill("Observer's newer unsent draft")
  attachment.resolve(success)
  await settled(observer, "success")
  await expect(notice(observer)).toHaveCount(0)
  await expect(input(observer)).toHaveValue("Observer's newer unsent draft")
  await expect(
    observer.getByText("Owner's one explicit send", { exact: true }),
  ).toBeVisible()
  assert.equal(
    preparations.filter((entry) => entry.actor === "observer" && !entry.active)
      .length,
    4,
  )
  assert.equal(sends.length, 1)
  assert.equal(sends[0].actor, "owner")
  assert.equal(cancels, 0)
})

test("legacy untyped preparation failure reattaches once to the confirmed active conversation", async () => {
  await reset()
  prepare = (entry) => (entry.active ? success : legacyConflict)
  const page = await open()
  await settled(page, "error")
  await input(page).fill("Preserve legacy-conflict draft")
  assert.equal(preparations.length, 1)
  activate()
  await settled(page, "success")
  await expect(notice(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue("Preserve legacy-conflict draft")
  assert.equal(preparations.length, 2)
  assert.deepEqual(sends, [])
  assert.equal(cancels, 0)
})

test("typed retries exhaust a fixed budget and active-turn recovery cannot loop or send", async () => {
  await reset()
  prepare = () => conflict
  const page = await open()
  await settled(page, "error")
  assert.equal(preparations.length, 3)
  await input(page).fill("Never automatically send this")
  activate()
  await expect.poll(() => preparations.length).toBe(6)
  await settled(page, "error")
  for (let index = 0; index < 3; index++)
    emit(workspaceA, { type: "turn_started", state: "running" })
  await page.waitForTimeout(1100)
  assert.equal(preparations.length, 6)
  await expect(notice(page)).toBeVisible()
  await expect(input(page)).toHaveValue("Never automatically send this")
  assert.deepEqual(sends, [])
  assert.equal(cancels, 0)
})

for (const [name, reply] of [
  ["untyped legacy message", legacyConflict],
  ["unrelated 409", genuineFailure],
  [
    "lowercase code",
    {
      status: 409,
      detail: { ...typedConflict, code: "configuration_in_progress" },
    },
  ],
  [
    "nonretryable code",
    { status: 409, detail: { ...typedConflict, retryable: false } },
  ],
  ["typed body with wrong status", { status: 503, detail: typedConflict }],
] as const) {
  test(`preparation does not automatically retry ${name}`, async () => {
    await reset()
    prepare = () => reply
    const page = await open()
    await settled(page, "error")
    await expect(notice(page)).toBeVisible()
    assert.equal(preparations.length, 1)
    assert.deepEqual(sends, [])
  })
}

test("genuine preparation failure stays visible after the one active reattachment fails", async () => {
  await reset()
  prepare = () => genuineFailure
  const page = await open()
  await settled(page, "error")
  await input(page).fill("Keep genuine-error draft")
  activate()
  await expect.poll(() => preparations.length).toBe(2)
  await settled(page, "error")
  await expect(notice(page)).toBeVisible()
  await notice(page).getByText("Technical details", { exact: true }).click()
  await expect(notice(page).locator("pre")).toHaveText(
    String(genuineFailure.detail),
  )
  emit(workspaceA, { type: "turn_started", state: "running" })
  await page.waitForTimeout(400)
  assert.equal(preparations.length, 2)
  await expect(input(page)).toHaveValue("Keep genuine-error draft")
  assert.deepEqual(sends, [])
})

test("a late workspace preparation failure cannot affect the newly opened workspace or drafts", async () => {
  await reset()
  const oldAttachment = gate()
  prepare = (entry) =>
    entry.workspace === workspaceB
      ? success
      : entry.active
        ? oldAttachment.promise
        : legacyConflict
  const page = await open()
  await settled(page, "error")
  await input(page).fill("Old workspace draft")
  activate()
  await expect
    .poll(() => preparations.filter((entry) => entry.active).length)
    .toBe(1)
  await props(page, { workspaceId: workspaceB })
  await settled(page, "success")
  await input(page).fill("New workspace draft")
  oldAttachment.resolve(genuineFailure)
  await page.waitForTimeout(100)
  await settled(page, "success")
  await expect(notice(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue("New workspace draft")
  const oldDraft = await page.evaluate(
    (key) => {
      const owner = sessionStorage.getItem("llm4ad:agent-draft-tab")
      return JSON.parse(
        sessionStorage.getItem(key) ||
          localStorage.getItem(`${key}:tab:${owner}`) ||
          localStorage.getItem(key) ||
          "{}",
      ).text
    },
    `llm4ad:agent-draft:${workspaceA}:${sessionId(workspaceA)}`,
  )
  assert.equal(oldDraft, "Old workspace draft")
  assert.deepEqual(sends, [])
})

test("a late successful reattachment cannot clear a different profile's genuine failure", async () => {
  await reset()
  const oldAttachment = gate()
  prepare = (entry) => (entry.active ? oldAttachment.promise : legacyConflict)
  const page = await open()
  await settled(page, "error")
  await input(page).fill("Draft across profile changes")
  activate()
  await expect
    .poll(() => preparations.filter((entry) => entry.active).length)
    .toBe(1)
  prepare = () => genuineFailure
  await props(page, {
    profileKey: "unavailable-binding",
    modelName: "New model",
  })
  await settled(page, "error")
  const beforeOldSuccess = preparations.length
  oldAttachment.resolve(success)
  await page.waitForTimeout(100)
  await settled(page, "error")
  await expect(notice(page)).toBeVisible()
  await expect(input(page)).toHaveValue("Draft across profile changes")
  assert.equal(preparations.length, beforeOldSuccess)
  assert.deepEqual(sends, [])
})

async function assertPromptInputFooter(page: Page) {
  const geometry = await page
    .locator(".agent-send, .agent-stop")
    .evaluate((element) => {
      const button = element as HTMLButtonElement
      const form = button.form
      const textarea = form?.querySelector("textarea")
      if (!form || !textarea) throw new Error("Composer form is missing")
      let panel = textarea.parentElement
      while (panel && parseFloat(getComputedStyle(panel).borderTopWidth) === 0)
        panel = panel.parentElement
      if (!panel) throw new Error("Text entry panel must have a visible border")
      const rect = (node: Element) => {
        const value = node.getBoundingClientRect()
        return {
          left: value.left,
          right: value.right,
          top: value.top,
          bottom: value.bottom,
        }
      }
      const controls = form.querySelector(".agent-model-controls")!
      return {
        button: rect(button),
        panel: rect(panel),
        textarea: rect(textarea),
        controls: rect(controls),
        form: rect(form),
        buttonInsideBorder: panel.contains(button),
        controlsInsideBorder: panel.contains(controls),
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
      }
    })
  assert.equal(geometry.buttonInsideBorder, true)
  assert.equal(geometry.controlsInsideBorder, true)
  assert(geometry.button.top >= geometry.textarea.bottom)
  assert(geometry.controls.top >= geometry.textarea.bottom)
  assert(geometry.button.bottom <= geometry.panel.bottom)
  assert(geometry.controls.bottom <= geometry.panel.bottom)
  assert(geometry.button.left >= geometry.form.left)
  assert(geometry.button.right <= geometry.form.right)
  assert(geometry.button.right >= geometry.form.right - 16)
  assert(geometry.textarea.right >= geometry.panel.right - 18)
  assert(geometry.documentWidth <= geometry.viewportWidth)
}

async function assertReadableRedStop(page: Page) {
  const stop = page.getByRole("button", { name: "Stop response", exact: true })
  for (const dark of [false, true]) {
    await page.evaluate((value) => {
      document.documentElement.classList.toggle("dark", value)
    }, dark)
    await expect
      .poll(async () =>
        stop.evaluate((element) => {
          const context = document.createElement("canvas").getContext("2d")!
          const read = (value: string) => {
            context.clearRect(0, 0, 1, 1)
            context.fillStyle = value
            context.fillRect(0, 0, 1, 1)
            return Array.from(context.getImageData(0, 0, 1, 1).data)
          }
          const style = getComputedStyle(element)
          const background = read(style.backgroundColor)
          const foreground = read(style.color)
          const luminance = (rgb: number[]) =>
            rgb.slice(0, 3).reduce((sum, channel, index) => {
              const value = channel / 255
              const linear =
                value <= 0.04045
                  ? value / 12.92
                  : ((value + 0.055) / 1.055) ** 2.4
              return sum + linear * [0.2126, 0.7152, 0.0722][index]
            }, 0)
          const levels = [luminance(background), luminance(foreground)].sort(
            (a, b) => b - a,
          )
          return (
            background[0] > background[1] * 1.5 &&
            background[0] > background[2] * 1.5 &&
            background[3] === 255 &&
            (levels[0] + 0.05) / (levels[1] + 0.05) >= 4.5
          )
        }),
      )
      .toBe(true)
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"))
}

for (const [device, viewport] of [
  ["desktop", { width: 1280, height: 720 }],
  ["mobile", { width: 360, height: 740 }],
] as const) {
  test(`composer ${device} uses one AI Elements input with its actions below the textarea`, async () => {
    await reset()
    const page = await open("owner", viewport)
    await settled(page, "success")
    await input(page).fill(
      "A draft with enough words to wrap on a phone. ".repeat(5),
    )
    const send = page.getByRole("button", { name: "Send message", exact: true })
    await expect(send).toHaveAttribute("type", "submit")
    await assertPromptInputFooter(page)
    await page.screenshot({
      path: `/tmp/llm4ad-composer-actions-${device}-send.png`,
    })
    await send.click()
    const stop = page.getByRole("button", {
      name: "Stop response",
      exact: true,
    })
    await expect(stop).toBeVisible()
    await expect(stop).toHaveAttribute("type", "button")
    await assertReadableRedStop(page)
    await input(page).fill("Keep the next unsent draft while stopping")
    await assertPromptInputFooter(page)
    await page.screenshot({
      path: `/tmp/llm4ad-composer-actions-${device}-stop.png`,
    })
    await stop.click()
    await expect(stop).toBeDisabled()
    await assertPromptInputFooter(page)
    await expect(input(page)).toHaveValue(
      "Keep the next unsent draft while stopping",
    )
    assert.equal(sends.length, 1)
    assert.equal(cancels, 1)
  })
}

test("composer preserves IME Enter, Shift+Enter, native form submission, and keyboard Stop", async () => {
  await reset()
  const page = await open("owner")
  await settled(page, "success")
  await input(page).fill("中文 composition draft")
  await input(page).focus()
  await input(page).dispatchEvent("keydown", {
    key: "Enter",
    code: "Enter",
    isComposing: true,
  })
  await input(page).dispatchEvent("keydown", {
    key: "Enter",
    code: "Enter",
    isComposing: false,
    keyCode: 229,
  })
  await input(page).press("Shift+Enter")
  await expect(input(page)).toHaveValue("中文 composition draft\n")
  assert.deepEqual(sends, [])
  await input(page).press("Tab")
  await expect(
    page.locator(".agent-model-controls [role=combobox]"),
  ).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(
    page.locator(".agent-model-controls button[aria-haspopup=dialog]"),
  ).toBeFocused()
  await page.keyboard.press("Tab")
  const send = page.getByRole("button", { name: "Send message", exact: true })
  await expect(send).toBeFocused()
  await page.keyboard.press("Enter")
  await expect.poll(() => sends.length).toBe(1)
  assert.equal(sends[0].body.text, "中文 composition draft\n")
  const stop = page.getByRole("button", { name: "Stop response", exact: true })
  await expect(stop).toBeVisible()
  await input(page).fill("Still editable during the accepted turn")
  await input(page).press("Enter")
  await expect(input(page)).toBeFocused()
  assert.equal(sends.length, 1)
  await stop.focus()
  await page.keyboard.press("Space")
  await expect(stop).toBeDisabled()
  assert.equal(cancels, 1)
  const turnId = workspace().active!.turn_id
  workspace().active = null
  emit(workspaceA, {
    type: "turn_finished",
    turn_id: turnId,
    state: "cancelled",
    withdrawn: false,
  })
  await expect(send).toBeVisible()
  await input(page).press("Enter")
  await expect.poll(() => sends.length).toBe(2)
  await expect(input(page)).toBeFocused()
})

test("composer's footer Stop cancels preparation without sending or changing the newer draft", async () => {
  await reset()
  const page = await open("owner")
  await settled(page, "success")
  const preparing = gate()
  prepare = () => preparing.promise
  await input(page).fill("Draft before preparation")
  await page.getByRole("button", { name: "Send message", exact: true }).click()
  const stop = page.getByRole("button", { name: "Stop response", exact: true })
  await expect(stop).toBeVisible()
  await assertPromptInputFooter(page)
  await expect(
    page.locator(".agent-model-controls [role=combobox]"),
  ).toBeDisabled()
  await expect(
    page.locator(".agent-model-controls button[aria-haspopup=dialog]"),
  ).toBeDisabled()
  await input(page).fill("Newer draft during preparation")
  await stop.click()
  preparing.resolve(success)
  await settled(page, "success")
  await expect(
    page.getByRole("button", { name: "Send message", exact: true }),
  ).toBeVisible()
  await expect(input(page)).toHaveValue("Newer draft during preparation")
  assert.deepEqual(sends, [])
  assert.equal(cancels, 0)
})

const history = (page: Page) =>
  page.getByRole("log", { name: "Conversation history", exact: true })
const jump = (page: Page) =>
  page.getByRole("button", { name: "Jump to latest", exact: true })
async function layoutFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let frames = 8
        const next = () => {
          if (--frames) requestAnimationFrame(next)
          else resolve()
        }
        requestAnimationFrame(next)
      }),
  )
}
const bottomGap = (page: Page) =>
  history(page).evaluate(
    (element) =>
      element.scrollHeight - element.clientHeight - element.scrollTop,
  )
function activityRows(kind: "tool" | "thinking", previous = 8, long = true) {
  return [
    ...Array.from({ length: previous }, (_, index) => ({
      id: `before-activity-${index}`,
      ordinal: index + 1,
      role: "assistant",
      content: `Earlier observation ${index}.\n\nEvidence before the activity.`,
    })),
    {
      id: "activity-to-read",
      ordinal: previous + 1,
      role: "assistant",
      kind,
      tool_name: kind === "tool" ? "Read" : undefined,
      status: "completed",
      turn_id: "active-turn",
      content: long
        ? "Full trace with evidence.\n".repeat(100)
        : "Brief trace.",
    },
    {
      id: "after-activity",
      ordinal: previous + 2,
      role: "assistant",
      turn_id: "active-turn",
      content: "A concise result after the activity.",
    },
  ]
}
async function readingPosition(page: Page) {
  return history(page).evaluate((viewport) => {
    const bounds = viewport.getBoundingClientRect()
    const row = Array.from(
      viewport.querySelectorAll<HTMLElement>("[data-agent-row]"),
    ).find((element) => {
      const rect = element.getBoundingClientRect()
      return rect.bottom > bounds.top && rect.top < bounds.bottom
    })!
    return {
      id: row.dataset.agentRow!,
      offset: row.getBoundingClientRect().top - bounds.top,
      summary: viewport
        .querySelector(".agent-activity button[data-agent-disclosure]")!
        .getBoundingClientRect().top,
    }
  })
}
async function expectReadingPosition(
  page: Page,
  before: Awaited<ReturnType<typeof readingPosition>>,
) {
  await expect
    .poll(async () => {
      const row = page.locator(`[data-agent-row="${before.id}"]`)
      if (!(await row.count())) return 10000
      return Math.abs(
        (await row.boundingBox())!.y -
          (await history(page).boundingBox())!.y -
          before.offset,
      )
    })
    .toBeLessThanOrEqual(8)
  const summary = page.locator(".agent-activity button[data-agent-disclosure]")
  assert(Math.abs((await summary.boundingBox())!.y - before.summary) <= 8)
}

for (const [kind, gesture, resume] of [
  ["tool", "click", "jump"],
  ["thinking", "Enter", "send"],
  ["tool", "Space", "jump"],
  ["thinking", "click", "manual"],
] as const) {
  test(`reading ${kind} with ${gesture} preserves the visible anchor through expansion and live output; ${resume} resumes following`, async () => {
    await reset()
    workspace().messages = activityRows(kind)
    activate()
    const page = await open()
    await settled(page, "success")
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
    await layoutFrames(page)
    const summary = page.locator(
      ".agent-activity button[data-agent-disclosure]",
    )
    await expect(summary).toBeInViewport()
    if (gesture !== "click") await summary.focus()
    const before = await readingPosition(page)
    if (gesture === "click") await summary.click()
    else await summary.press(gesture)
    await expect(page.locator(".agent-activity-body")).toBeVisible()
    await layoutFrames(page)
    await expectReadingPosition(page, before)
    await expect(jump(page)).toBeVisible()
    emit(workspaceA, {
      type: "text_delta",
      message_id: "after-activity",
      text: `\n\n${"Later streamed evidence.\n\n".repeat(30)}`,
    })
    await layoutFrames(page)
    await expectReadingPosition(page, before)
    if (resume === "jump") await jump(page).click()
    else if (resume === "manual") {
      const bounds = (await history(page).boundingBox())!
      await page.mouse.move(bounds.x + bounds.width - 8, bounds.y + 16)
      await page.mouse.wheel(0, 10000)
    } else {
      workspace().active = null
      emit(workspaceA, {
        type: "turn_finished",
        turn_id: "active-turn",
        state: "completed",
      })
      await input(page).fill("An explicit new question resumes following")
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click()
      await expect.poll(() => sends.length).toBe(1)
    }
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
    await expect(jump(page)).toHaveCount(0)
    emit(workspaceA, {
      type: "message",
      message: {
        id: "post-resume",
        role: "assistant",
        turn_id: workspace().active!.turn_id,
        content: "New output after explicit resume.\n\n".repeat(40),
      },
    })
    await layoutFrames(page)
    await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
    assert.equal(sends.length, resume === "send" ? 1 : 0)
    assert.equal(cancels, 0)
  })
}

test("opening a long activity from a fitting transcript pauses before expansion; collapse restores fit without a false jump", async () => {
  await reset()
  workspace().messages = activityRows("tool", 0)
  activate()
  const page = await open()
  await settled(page, "success")
  await layoutFrames(page)
  assert(
    (await history(page).evaluate(
      (element) => element.scrollHeight - element.clientHeight,
    )) <= 2,
  )
  const before = await readingPosition(page)
  const summary = page.locator(".agent-activity button[data-agent-disclosure]")
  await summary.click()
  await expect(page.locator(".agent-activity-body")).toBeVisible()
  await layoutFrames(page)
  await expect.poll(() => bottomGap(page)).toBeGreaterThan(20)
  await expectReadingPosition(page, before)
  await expect(jump(page)).toBeVisible()
  await summary.press("Space")
  await expect(page.locator(".agent-activity-body")).toHaveCount(0)
  await layoutFrames(page)
  await expect(jump(page)).toHaveCount(0)
  emit(workspaceA, {
    type: "text_delta",
    message_id: "after-activity",
    text: "\n\nNew output after fitting collapse.\n\n".repeat(35),
  })
  await layoutFrames(page)
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
  assert.deepEqual(sends, [])
})

test("an activity that still fits creates no jump affordance and keeps later output following", async () => {
  await reset()
  workspace().messages = activityRows("thinking", 0, false)
  activate()
  const page = await open()
  await settled(page, "success")
  await page
    .locator(".agent-activity button[data-agent-disclosure]")
    .press("Enter")
  await expect(page.locator(".agent-activity-body")).toBeVisible()
  await layoutFrames(page)
  await expect(jump(page)).toHaveCount(0)
  emit(workspaceA, {
    type: "text_delta",
    message_id: "after-activity",
    text: "\n\nLive output after a short detail.\n\n".repeat(35),
  })
  await layoutFrames(page)
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
  await expect(jump(page)).toHaveCount(0)
  assert.deepEqual(sends, [])
})

test("a programmatically revealed subagent question does not create user reading intent", async () => {
  await reset()
  workspace().messages = [
    ...activityRows("tool").filter((row) => row.id.startsWith("before-")),
    {
      id: "question-launch",
      role: "assistant",
      kind: "tool",
      tool_name: "Agent",
      tool_use_id: "question-launch",
      parent_tool_use_id: null,
      turn_id: "active-turn",
      status: "completed",
    },
    {
      id: "agent:question-helper",
      role: "assistant",
      kind: "agent",
      task_id: "question-helper",
      task_type: "local_agent",
      tool_use_id: "question-launch",
      parent_tool_use_id: null,
      turn_id: "active-turn",
      status: "running",
      content: "Confirm the available evidence",
    },
    {
      id: "after-question-helper",
      role: "assistant",
      content: "The parent keeps presenting its findings.",
    },
  ]
  activate()
  const page = await open()
  await settled(page, "success")
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
  const trigger = page.locator(
    ".agent-activity[data-task-id='question-helper'] > button[data-agent-disclosure]",
  )
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  emit(workspaceA, {
    type: "message",
    message: {
      id: "helper-question-tool",
      role: "assistant",
      kind: "tool",
      tool_name: "AskUserQuestion",
      tool_use_id: "helper-question-tool",
      parent_tool_use_id: "question-launch",
      turn_id: "active-turn",
      interaction: {
        id: "helper-question",
        turn_id: "active-turn",
        tool_use_id: "helper-question-tool",
        tool_name: "AskUserQuestion",
        parent_tool_use_id: "question-launch",
        state: "pending",
        input: {
          questions: [
            {
              question: "Which evidence should be checked?",
              options: [{ label: "Measurements" }, { label: "References" }],
            },
          ],
        },
      },
    },
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(
    page.locator("[data-interaction-id='helper-question']"),
  ).toHaveCount(1)
  await expect(page.locator(".agent-activity-body")).toBeVisible()
  await layoutFrames(page)
  await expect.poll(() => bottomGap(page)).toBeLessThanOrEqual(2)
  await expect(jump(page)).toHaveCount(0)
  assert.deepEqual(sends, [])
})
