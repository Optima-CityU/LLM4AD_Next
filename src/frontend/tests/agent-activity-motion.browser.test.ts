import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
} from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let origin: string
let cacheDir: string
const contexts: BrowserContext[] = []

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-activity-motion-"))
  const app = await transformWithEsbuild(
    `
    import React,{useEffect,useState} from 'react'
    import {createRoot} from 'react-dom/client'
    import {AgentElementView} from '@/components/AgentBridge/AgentElements'
    import {AgentRuntimeProgress} from '@/components/AgentBridge/AgentRuntimeProgress'
    import {AgentComposerActionIcon,AgentHistoryLoading} from '@/components/AgentBridge/AgentActivityFeedback'
    import {elementExpansionKeys,projectAgentElements} from '@/components/AgentBridge/agentElementsModel'
    import i18n from '@/i18n'
    import '@/index.css'
    import '@/components/AgentBridge/AgentBridge.css'
    i18n.changeLanguage('en')
    window.motionEvidence={answers:0,edits:0,reading:0}
    function App(){
      const [state,setState]=useState(window.initialMotion || {messages:[]})
      const [overrides,setOverrides]=useState(new Map())
      window.motionUpdate=patch=>setState(old=>({...old,...patch}))
      const expand=(node,open)=>setOverrides(old=>{const next=new Map(old);for(const id of elementExpansionKeys(node)){next.delete(id);next.set(id,open)}return next})
      return <main className='agent-bridge' data-motion-fixture='' style={{maxWidth:800,margin:'auto',padding:24}}>
        <section data-motion-elements=''>
          {projectAgentElements(state.messages || [],state.interactions || []).map(node=><AgentElementView key={node.id} node={node}
            expandedIds={new Set([...overrides].filter(([,value])=>value).map(([id])=>id))} openOverrides={overrides} onExpandedChange={expand}
            activeTurnId={state.activeTurnId} canEdit={true} onEdit={()=>window.motionEvidence.edits++} onOpenArtifact={()=>{}}
            onAnswer={async()=>{window.motionEvidence.answers++}} onReadingIntent={()=>window.motionEvidence.reading++}/>) }
        </section>
        {state.runtime && <AgentRuntimeProgress status={state.runtime} fallback='Working…' cancelling={state.cancelling}/>}
        {state.actionState && <button type='button' aria-label='Fixture action' className={state.actionState.startsWith('stop')?'agent-stop':'agent-send'}><AgentComposerActionIcon state={state.actionState}/></button>}
        {state.history && <AgentHistoryLoading/>}
      </main>
    }
    createRoot(document.getElementById('root')).render(<App/>)
    `,
    "activity-motion-fixture.tsx",
    { loader: "tsx", jsx: "automatic" },
  )
  server = await createServer({
    configFile: false,
    root,
    cacheDir,
    resolve: { alias: { "@": `${root}/src` } },
    optimizeDeps: {
      noDiscovery: true,
      include: [
        "react",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "react-dom/client",
        "@shadcn/react/questionnaire",
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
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
    plugins: [
      tailwindcss(),
      {
        name: "activity-motion-fixture",
        resolveId(id) {
          if (id === "virtual:activity-motion") return "\0activity-motion"
        },
        load(id) {
          if (id === "\0activity-motion") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/motion-test")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__activity-motion"></script></body></html>',
              )
              return
            }
            next()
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
  await Promise.all(contexts.map((context) => context.close()))
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function open(
  state: Record<string, unknown>,
  reducedMotion: "reduce" | "no-preference" = "no-preference",
) {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 760 },
    reducedMotion,
  })
  contexts.push(context)
  const page = await context.newPage()
  let requests = 0
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/api/**", (route) => {
    requests++
    return route.abort()
  })
  await page.addInitScript((initialMotion) => {
    Object.assign(window, { initialMotion })
  }, state)
  await page.goto(`${origin}/motion-test`)
  await expect(page.locator("[data-motion-fixture]")).toBeVisible()
  await frames(page)
  return {
    page,
    verify() {
      assert.equal(requests, 0, "presentation must not issue API requests")
      assert.deepEqual(errors, [])
    },
  }
}

async function frames(page: Page, count = 2) {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let remaining = count
        const tick = () =>
          --remaining ? requestAnimationFrame(tick) : resolve()
        requestAnimationFrame(tick)
      }),
    count,
  )
}

async function update(page: Page, patch: Record<string, unknown>) {
  await page.evaluate((patch) => {
    ;(window as any).motionUpdate(patch)
  }, patch)
  await frames(page)
}

async function settle(page: Page) {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter(
        (animation) => animation.effect?.getTiming().iterations !== Infinity,
      )
    await Promise.all(
      finite.map((animation) => animation.finished.catch(() => {})),
    )
  })
  await frames(page)
}

const call = (patch: Record<string, unknown> = {}) => ({
  id: "motion-call",
  tool_use_id: "motion-call",
  turn_id: "motion-turn",
  parent_tool_use_id: null,
  role: "assistant",
  kind: "tool",
  tool_name: "Read",
  status: "completed",
  input: { file_path: "synthetic.py" },
  content: "Full synthetic output\n".repeat(60),
  ...patch,
})

test("closing a tool retains heavy DOM through the exit animation and then releases it", async () => {
  const { page, verify } = await open({ messages: [call()] })
  const trigger = page.locator("[data-agent-call-trigger]")
  await expect(page.locator("pre")).toHaveCount(0)
  await trigger.click()
  await expect(page.locator("pre")).toHaveCount(2)
  await settle(page)
  await trigger.click()
  const exit = await page.evaluate(() => {
    const body = document.querySelector("[data-slot=trace-collapsible-content]")
    return {
      retained: Boolean(body?.querySelector("pre")),
      state: body?.getAttribute("data-state"),
      animations: body?.getAnimations().map((animation) => ({
        duration: animation.effect?.getTiming().duration,
        state: animation.playState,
      })),
    }
  })
  assert.equal(exit.retained, true, "Radix must own the exiting heavy subtree")
  assert.equal(exit.state, "closed")
  assert(exit.animations?.some((animation) => animation.state === "running"))
  await settle(page)
  await expect(page.locator("pre")).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  verify()
})

test("the first manual open uses a real disclosure animation", async () => {
  const { page, verify } = await open({ messages: [call()] })
  await page.locator("[data-agent-call-trigger]").click()
  const entry = await page.evaluate(() => {
    const body = document.querySelector(
      "[data-slot=trace-collapsible-content]",
    )!
    return body.getAnimations().map((animation) => ({
      duration: animation.effect?.getTiming().duration,
      state: animation.playState,
    }))
  })
  assert(entry.some((animation) => animation.state === "running"))
  assert(entry.some((animation) => animation.duration === 180))
  await settle(page)
  await expect(page.locator("[data-agent-call-content]")).toBeVisible()
  verify()
})

test("runtime activity and a running tool animate without animating settled history", async () => {
  const { page, verify } = await open({
    messages: [call({ status: "running" })],
    runtime: {
      turn_id: "motion-turn",
      source: "sdk",
      phase: "tool_running",
      tool_name: "Read",
      updated_at: "2026-12-10T00:00:00Z",
    },
  })
  const active = await page.evaluate(() => ({
    indicator: document.querySelector(".agent-active-dot")!.getAnimations()
      .length,
    title: document.querySelector("[data-slot=trace-title]")!.getAnimations()
      .length,
  }))
  assert(
    active.indicator > 0,
    "the runtime indicator must signal actual activity",
  )
  assert(active.title > 0, "a running trace title needs its scoped shimmer")
  await update(page, { messages: [call()], runtime: null })
  await settle(page)
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0)
  verify()
})

test("mixed-tool runs keep both trace levels lazy through their parent exit", async () => {
  const { page, verify } = await open({
    messages: [
      call(),
      call({ id: "glob-call", tool_use_id: "glob-call", tool_name: "Glob" }),
    ],
  })
  const run = page.locator("[data-agent-run]")
  const trigger = run.locator(":scope > [data-agent-run-trigger]")
  await expect(run).toHaveAttribute("data-call-count", "2")
  await expect(page.locator("[data-agent-call]")).toHaveCount(0)
  await trigger.click()
  await settle(page)
  await expect(page.locator("[data-agent-call]")).toHaveCount(2)
  await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
  await page
    .locator('[data-tool-call-id="motion-call"] [data-agent-call-trigger]')
    .click()
  await settle(page)
  await expect(page.locator("[data-agent-call-content]")).toHaveCount(1)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  assert.equal(await run.locator("pre").count(), 2)
  await settle(page)
  await expect(run.locator("[data-agent-call]")).toHaveCount(0)
  await expect(page.locator("[data-agent-run-content]")).toHaveCount(0)
  await expect(page.locator("pre")).toHaveCount(0)
  verify()
})

test("rapid reopen and reduced motion reach the right final visibility and focus", async () => {
  for (const reduced of ["no-preference", "reduce"] as const) {
    const { page, verify } = await open({ messages: [call()] }, reduced)
    const trigger = page.locator("[data-agent-call-trigger]")
    await trigger.focus()
    await trigger.press("Enter")
    await settle(page)
    await expect(trigger).toBeFocused()
    await trigger.press("Enter")
    await trigger.press("Enter")
    await settle(page)
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(page.locator("[data-agent-call-content]")).toBeVisible()
    assert.equal(
      await page
        .locator("[data-slot=trace-collapsible-content]")
        .getAttribute("inert"),
      null,
    )
    await trigger.press("Enter")
    await settle(page)
    await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
    await expect(trigger).toBeFocused()
    if (reduced === "reduce")
      assert.equal(
        await page.evaluate(() => document.getAnimations().length),
        0,
      )
    verify()
  }
})

const thought = (status: string) => ({
  id: "motion-thought",
  turn_id: "motion-turn",
  parent_tool_use_id: null,
  kind: "thinking",
  role: "assistant",
  status,
  content: "Streaming reasoning remains readable without a status badge.",
})

test("continuous reasoning autoopens and autocloses while explicit reader choices win", async () => {
  for (const reduced of ["no-preference", "reduce"] as const) {
    const { page, verify } = await open(
      {
        messages: [thought("completed")],
        activeTurnId: "motion-turn",
      },
      reduced,
    )
    const reasoning = page.locator(".agent-trace-thought")
    const trigger = reasoning.locator(":scope > [data-agent-disclosure]")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await update(page, { messages: [thought("running")] })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await settle(page)
    await expect(reasoning.locator(".agent-markdown")).toContainText(
      "Streaming reasoning",
    )
    await expect(reasoning.locator(".agent-execution-status")).toHaveCount(0)
    await reasoning
      .getByRole("button", { name: "Copy message", exact: true })
      .focus()
    await update(page, { messages: [thought("completed")] })
    await settle(page)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toBeFocused()
    await expect(reasoning.locator(".agent-markdown")).toHaveCount(0)
    await update(page, { messages: [thought("running")] })
    await trigger.click()
    await settle(page)
    await update(page, { messages: [thought("running"), call()] })
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await trigger.click()
    await settle(page)
    await update(page, { messages: [thought("completed"), call()] })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(reasoning.locator(".agent-markdown")).toBeVisible()
    verify()
  }
})

test("verified subagent results and pending questions survive their disclosure lifecycle", async () => {
  const question = {
    id: "motion-question",
    turn_id: "motion-turn",
    tool_use_id: "ask-question",
    parent_tool_use_id: "spawn-agent",
    tool_name: "AskUserQuestion",
    state: "pending",
    input: {
      questions: [
        { question: "Keep this evidence?", options: [{ label: "Keep" }] },
      ],
    },
  }
  const { page, verify } = await open({
    messages: [
      call({
        id: "agent-launch",
        tool_use_id: "spawn-agent",
        tool_name: "Agent",
        input: { description: "Verify the synthetic result" },
        content: JSON.stringify({
          agentId: "verified-agent",
          status: "completed",
          content: [
            { type: "text", text: "Verified synthetic final response." },
          ],
        }),
      }),
      {
        id: "agent-task",
        turn_id: "motion-turn",
        parent_tool_use_id: null,
        tool_use_id: "spawn-agent",
        task_id: "verified-agent",
        task_type: "local_agent",
        role: "assistant",
        kind: "agent",
        status: "completed",
        content: "Verify the synthetic result",
      },
      call({
        id: "agent-child",
        tool_use_id: "agent-child",
        parent_tool_use_id: "spawn-agent",
      }),
    ],
    interactions: [question],
  })
  const task = page.locator('[data-task-id="verified-agent"]')
  const trigger = task.locator(":scope > [data-agent-disclosure]")
  await expect(
    page.getByText("Keep this evidence?", { exact: true }),
  ).toBeVisible()
  await trigger.click()
  await settle(page)
  await expect(task.locator("[data-agent-task-result]")).toContainText(
    "Verified synthetic final response.",
  )
  await expect(task.locator('[data-tool-call-id="agent-child"]')).toHaveCount(1)
  await trigger.click()
  await settle(page)
  await expect(task.locator("[data-agent-task-result]")).toHaveCount(0)
  await expect(
    page.getByText("Keep this evidence?", { exact: true }),
  ).toBeVisible()
  assert.equal(await page.evaluate("window.motionEvidence.answers"), 0)
  verify()
})

test("composer action layers crossfade at fixed size and never animate an idle action", async () => {
  const { page, verify } = await open({ messages: [], actionState: "send" })
  const icon = page.locator(".agent-composer-action-icon")
  const initial = await icon.boundingBox()
  assert(initial && initial.width === 16 && initial.height === 16)
  await expect(icon).toHaveAttribute("aria-hidden", "true")
  await expect(icon.locator("[data-icon-layer]")).toHaveCount(3)
  for (const state of ["sending", "stop", "stopping", "send"]) {
    await update(page, { actionState: state })
    const transitionDurations = await icon.evaluate((element) =>
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.effect?.getTiming().duration),
    )
    assert(transitionDurations.includes(120))
    await settle(page)
    const box = await icon.boundingBox()
    assert.equal(box?.width, initial.width)
    assert.equal(box?.height, initial.height)
    const layer =
      state === "sending" || state === "stopping" ? "pending" : state
    await expect(icon.locator(`[data-icon-layer="${layer}"]`)).toHaveCSS(
      "opacity",
      "1",
    )
    const infinite = await icon.evaluate(
      (element) =>
        element
          .getAnimations({ subtree: true })
          .filter(
            (animation) =>
              animation.effect?.getTiming().iterations === Infinity,
          ).length,
    )
    assert.equal(infinite, layer === "pending" ? 1 : 0)
  }
  await expect(
    page.getByRole("button", { name: "Fixture action" }),
  ).toBeVisible()
  verify()
  const reduced = await open({ messages: [], actionState: "sending" }, "reduce")
  assert.equal(
    await reduced.page.evaluate(() => document.getAnimations().length),
    0,
  )
  reduced.verify()
})

test("history skeleton is delayed, accessible, static for reduced motion and removed on unmount", async () => {
  for (const reduced of ["no-preference", "reduce"] as const) {
    const { page, verify } = await open({ messages: [] }, reduced)
    await page.evaluate(() => {
      ;(window as any).motionLoadingStarted = performance.now()
      const observer = new MutationObserver(() => {
        if (!document.querySelector("[data-slot=skeleton]")) return
        ;(window as any).motionSkeletonSeen = performance.now()
        observer.disconnect()
      })
      observer.observe(document.querySelector("[data-motion-fixture]")!, {
        subtree: true,
        childList: true,
      })
      ;(window as any).motionUpdate({ history: true })
    })
    await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0)
    await expect(page.locator("[data-slot=skeleton]")).toHaveCount(3)
    await expect(page.getByRole("status")).toContainText("Loading conversation")
    await expect(page.getByRole("status")).toHaveAttribute(
      "aria-live",
      "polite",
    )
    await expect(page.getByRole("status")).toHaveAttribute(
      "aria-atomic",
      "true",
    )
    assert(
      await page.evaluate(
        () =>
          (window as any).motionSkeletonSeen -
            (window as any).motionLoadingStarted >=
          110,
      ),
    )
    const animations = await page
      .locator(".agent-history-skeleton")
      .evaluate((element) => element.getAnimations({ subtree: true }).length)
    assert.equal(animations, reduced === "reduce" ? 0 : 3)
    await update(page, { history: false })
    await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0)
    await expect(page.getByRole("status")).toHaveCount(0)
    await update(page, { history: true })
    await update(page, { history: false })
    await frames(page, 10)
    await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0)
    verify()
  }
})

test("only pending sender overlays get feedback and acceptance clears it on the same user row", async () => {
  const message = {
    id: "sender-turn",
    turn_id: "sender-turn",
    role: "user",
    kind: "text",
    content: "Synthetic pending message",
  }
  const { page, verify } = await open({
    messages: [{ ...message, pending_send_state: "preparing" }],
  })
  const row = page.locator('[data-message-id="sender-turn"].agent-message')
  await row.evaluate((element) => {
    ;(window as any).motionSenderRow = element
  })
  for (const state of ["preparing", "sending", "unconfirmed"]) {
    await update(page, {
      messages: [{ ...message, pending_send_state: state }],
    })
    await expect(row).toHaveAttribute("data-agent-pending-turn", "sender-turn")
    await expect(row).toHaveAttribute("data-agent-send-state", state)
    await expect(row.locator(".agent-pending-send")).toBeVisible()
    await expect(
      row.getByRole("button", { name: "Edit message", exact: true }),
    ).toHaveCount(0)
    await expect(
      row.getByRole("button", { name: "Copy message", exact: true }),
    ).toBeVisible()
    const active = await row
      .locator(".agent-active-dot")
      .evaluate((element) => element.getAnimations().length)
    assert.equal(active, state === "unconfirmed" ? 0 : 1)
  }
  for (const state of [undefined, "future-state"]) {
    await update(page, {
      messages: [{ ...message, pending_send_state: state }],
    })
    await expect(row.locator(".agent-pending-send")).toHaveCount(0)
    await expect(
      row.getByRole("button", { name: "Edit message", exact: true }),
    ).toBeVisible()
    assert.equal(await row.getAttribute("data-agent-pending-turn"), null)
    assert.equal(
      await row.evaluate(
        (element) => element === (window as any).motionSenderRow,
      ),
      true,
    )
  }
  assert.equal(await page.evaluate("window.motionEvidence.edits"), 0)
  verify()
})
