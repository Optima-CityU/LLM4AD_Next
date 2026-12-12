import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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

test("final PDF approval explains the exact user action before showing build metadata", async () => {
  const { page, errors } = await open(
    {
      leafLifecycle: true,
      messages: [],
      interactions: [
        {
          id: "final-pdf-approval",
          turn_id: "final-turn",
          state: "pending",
          tool_name: "mcp__llm4ad_stage__confirm_final_document",
          input: {
            source_version_id: "current-source",
            expected_source_hash: "a".repeat(64),
            build_id: "b".repeat(64),
          },
        },
      ],
    },
    "zh",
  )
  const card = page.locator('[data-interaction-id="final-pdf-approval"]')
  await expect(
    card.getByRole("button", { name: "批准最终 PDF", exact: true }),
  ).toBeVisible()
  await expect(card).toContainText("确认不会改写正文")
  await expect(card.locator("details")).not.toHaveAttribute("open")
  await expect(card.locator("pre")).not.toBeVisible()
  assert.deepEqual(
    await page.evaluate(() => (window as any).elementsEvidence.answers),
    [],
  )
  await card.getByRole("button", { name: "批准最终 PDF", exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => (window as any).elementsEvidence.answers))
    .toEqual([{ id: "final-pdf-approval", answer: { approved: true } }])
  assert.deepEqual(errors, [])
})

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-elements-"))
  const app = await transformWithEsbuild(
    `
    import React,{useRef,useState,useEffect,useLayoutEffect} from 'react'
    import {createRoot} from 'react-dom/client'
    import {AgentTranscript} from '@/components/AgentBridge/AgentTranscript'
    import {AgentElementView} from '@/components/AgentBridge/AgentElements'
    import {elementExpansionKeys,projectAgentElements} from '@/components/AgentBridge/agentElementsModel'
    import {InputGroup,InputGroupTextarea} from '@/components/ui/input-group'
    import i18n from '@/i18n'
    import '@/index.css'
    import '@/components/AgentBridge/AgentBridge.css'
    i18n.changeLanguage(new URLSearchParams(location.search).get('lang') || 'en');
    window.elementsEvidence={answers:[],edits:[],artifacts:[],programmatic:0,reading:0};window.answerMode='resolve';
    function View(){
      const [state,setState]=useState(window.initialElements || {messages:[]});
      const viewport=useRef(null),transcript=useRef(null),following=useRef(true);
      const [followingBottom,setFollowingBottom]=useState(true);
      const [editing,setEditing]=useState(null),[draft,setDraft]=useState('');
      const [openOverrides,setOpenOverrides]=useState(new Map());
      const expandedIds=new Set([...openOverrides].filter(([,open])=>open).map(([id])=>id));
      const expand=(node,open)=>setOpenOverrides(previous=>{const next=new Map(previous);for(const id of elementExpansionKeys(node)){next.delete(id);next.set(id,open)}return next});
      useEffect(()=>{const update=e=>setState(old=>({...old,...e.detail}));window.addEventListener('elements-props',update);return()=>window.removeEventListener('elements-props',update)},[]);
      useLayoutEffect(()=>{window.elementsHandle={capture:()=>transcript.current.captureAnchor(),restore:a=>{following.current=false;setFollowingBottom(false);transcript.current.restoreAnchor(a)},latest:()=>{following.current=true;setFollowingBottom(true);transcript.current.scrollToLatest()},cancel:()=>transcript.current.cancelAnchor(),restoring:()=>transcript.current.isRestoringAnchor()}});
      const reading=()=>{const anchor=transcript.current.captureAnchor();following.current=false;setFollowingBottom(false);if(anchor)transcript.current.restoreAnchor(anchor)};
      const answer=async(id,answer)=>{window.elementsEvidence.answers.push({id,answer});if(window.answerMode==='reject')throw new Error('Answer rejected by the server');if(window.answerMode==='hold')await new Promise(resolve=>{window.answerRelease=resolve})};
      return <main data-elements-fixture='' style={{height:'100dvh',display:'flex',flexDirection:'column',maxWidth:900,margin:'0 auto'}}>
        <div ref={viewport} role='log' aria-label='Elements history' tabIndex={0} className='agent-history' style={{flex:1,minHeight:0}}>
          <div className='agent-history-content' aria-live='off'>
            {state.leafLifecycle ? projectAgentElements(state.messages || [],state.interactions || []).map(node=><AgentElementView key={String(state.leafEpoch || 0)+':'+node.id} node={node} expandedIds={expandedIds} openOverrides={openOverrides} onExpandedChange={expand} activeTurnId={state.activeTurnId} canEdit={true} onEdit={()=>{}} onOpenArtifact={()=>{}} onAnswer={answer} onReadingIntent={()=>window.elementsEvidence.reading++}/>) : <AgentTranscript ref={transcript} messages={state.messages || []} interactions={state.interactions || []} viewportRef={viewport}
              activeTurnId={state.activeTurnId} followingBottom={followingBottom} isFollowingBottom={()=>following.current} onProgrammaticScroll={()=>window.elementsEvidence.programmatic++}
              canEdit={true} onEdit={m=>{window.elementsEvidence.edits.push(m);setEditing(m.id);setDraft(String(m.content || ''))}} onOpenArtifact={p=>window.elementsEvidence.artifacts.push(p)}
              onReadingIntent={reading} onAnswer={answer} editingMessageId={editing}
              editingContent={editing?<InputGroup><InputGroupTextarea aria-label='Inline draft' form='fixture-edit' value={draft} onChange={e=>setDraft(e.target.value)}/></InputGroup>:null}/>}
          </div>
        </div>
        <form id='fixture-edit' onSubmit={e=>e.preventDefault()}><button type='button' onClick={()=>window.elementsHandle.latest()}>Fixture latest</button></form>
      </main>
    }
    createRoot(document.getElementById('root')).render(<View/>);
  `,
    "elements-fixture.tsx",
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
        "@shadcn/react/questionnaire",
        "@tanstack/react-virtual",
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
    resolve: { alias: { "@": `${root}/src` } },
    plugins: [
      tailwindcss(),
      {
        name: "elements-fixture",
        resolveId(id) {
          if (id === "virtual:elements") return "\0elements"
        },
        load(id) {
          if (id === "\0elements") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/elements-ui")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__elements"></script></body></html>',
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
async function open(state: Record<string, unknown>, lang = "en") {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    permissions: ["clipboard-read", "clipboard-write"],
  })
  contexts.push(context)
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript((value) => {
    Object.assign(window, { initialElements: value })
  }, state)
  await page.goto(`${origin}/elements-ui?lang=${lang}`)
  await expect(page.locator("[data-elements-fixture]")).toBeVisible()
  return { page, errors }
}
async function props(page: Page, value: Record<string, unknown>) {
  await page.evaluate(
    (detail) =>
      window.dispatchEvent(new CustomEvent("elements-props", { detail })),
    value,
  )
}
async function layout(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let left = 8
        const tick = () => (--left ? requestAnimationFrame(tick) : resolve())
        requestAnimationFrame(tick)
      }),
  )
}
const tool = (id: string, patch: Record<string, unknown> = {}) => ({
  id,
  tool_use_id: id,
  role: "assistant",
  kind: "tool",
  tool_name: "Read",
  turn_id: "turn",
  parent_tool_use_id: null,
  status: "completed",
  ...patch,
})
const request = {
  id: "question",
  turn_id: "turn",
  tool_use_id: "ask",
  tool_name: "AskUserQuestion",
  state: "pending",
  parent_tool_use_id: null,
  input: {
    questions: [
      {
        question: "Which evidence?",
        multiSelect: true,
        options: [{ label: "A,B" }, { label: "C" }],
      },
      { question: "Why?", options: [{ label: "Reason one" }] },
    ],
  },
}
const requestRow = (interaction: Record<string, unknown> = request) => ({
  id: "request-message",
  role: "assistant",
  kind: "tool",
  turn_id: "turn",
  tool_use_id: "ask",
  parent_tool_use_id: interaction.parent_tool_use_id,
  interaction,
})

test("tools, tasks and questions retain execution labels while reasoning stays free of state decoration", async () => {
  const states = [
    ["interrupted", "Interrupted", "已中断"],
    ["cancelled", "Cancelled", "已取消"],
    ["completed", "Completed", "已完成"],
    ["failed", "Failed", "失败"],
    ["pending", "Pending", "等待中"],
    ["running", "Running", "运行中"],
    ["accepted", "Accepted", "已接收"],
    ["cancelling", "Stopping", "正在停止"],
    ["stopped", "Stopped", "已停止"],
    ["error", "Failed", "失败"],
    [undefined, "Unknown status", "状态未知"],
    ["", "Unknown status", "状态未知"],
    ["   ", "Unknown status", "状态未知"],
    ["future_state", "future_state", "future_state"],
  ] as const
  for (const language of ["en", "zh"]) {
    const { page, errors } = await open({ leafLifecycle: true }, language)
    for (const [state, english, chinese] of states) {
      await props(page, {
        messages: [
          {
            id: "state-thought",
            role: "assistant",
            kind: "thinking",
            turn_id: "state-turn",
            parent_tool_use_id: null,
            status: state,
            content: "Retained reasoning.",
          },
          tool("state-tool", { turn_id: "state-turn", status: state }),
          {
            id: "state-task",
            role: "assistant",
            kind: "agent",
            turn_id: "state-turn",
            task_id: "state-task",
            task_type: "local_agent",
            status: state,
            content: "Retained task brief.",
          },
        ],
      })
      const thought = page.locator('[data-kind="thinking"]')
      await expect(thought).toBeVisible()
      await expect(thought.locator(".agent-execution-status")).toHaveCount(0)
      await expect(
        thought.locator('[data-slot="trace-line"]'),
      ).not.toHaveAttribute("data-status")
      for (const selector of [
        '[data-tool-call-id="state-tool"]',
        '[data-task-id="state-task"]',
      ]) {
        const badge = page.locator(selector).locator(".agent-execution-status")
        await expect(badge).toBeVisible()
        await expect(badge).toHaveText(language === "zh" ? chinese : english)
        await expect
          .poll(() => badge.getAttribute("data-native-state"))
          .toBe(state ?? null)
        await expect(badge.locator('svg[aria-hidden="true"]')).toHaveCount(1)
      }
    }
    for (const state of [
      "interrupted",
      "cancelled",
      "answered",
      "denied",
    ] as const) {
      await props(page, {
        messages: [requestRow({ ...request, state })],
      })
      await expect(
        page.locator(
          `[data-interaction-state="${state}"] .agent-execution-status`,
        ),
      ).toBeVisible()
    }
    assert.deepEqual(errors, [])
  }
})

test("a mixed terminal tool run cannot hide interruption behind its last completed call", async () => {
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [
      tool("unfinished", { ordinal: 1, status: "interrupted" }),
      tool("finished", { ordinal: 2, status: "completed" }),
    ],
  })
  const header = page.locator("[data-agent-run-trigger]")
  await expect(header).toContainText("Interrupted")
  await expect(header.locator('[data-state="completed"]')).toHaveCount(0)
  await props(page, {
    messages: [
      tool("unfinished", { ordinal: 1, status: "interrupted" }),
      tool("failed", { ordinal: 2, status: "failed" }),
      tool("finished", { ordinal: 3, status: "completed" }),
    ],
  })
  await expect(header.locator('[data-state="failed"]')).toBeVisible()
  await expect(header.locator('[data-state="interrupted"]')).toContainText("1")
  await props(page, {
    messages: [
      tool("unfinished", { ordinal: 1, status: undefined }),
      tool("finished", { ordinal: 2, status: "completed" }),
    ],
  })
  await expect(header.locator('[data-state="completed"]')).toHaveCount(0)
  await expect(header).toContainText("Unknown status")
  assert.deepEqual(errors, [])
})

test("execution labels align at the same edge for different tool names on desktop and mobile", async () => {
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [
      tool("short", { ordinal: 1, status: "running" }),
      tool("long", {
        ordinal: 2,
        tool_name: `mcp__unknown__${"long_tool_name_".repeat(10)}`,
        status: "interrupted",
      }),
      tool("search", {
        ordinal: 3,
        tool_name: "mcp__research_search__search",
        status: "failed",
      }),
    ],
  })
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 740 })
    const labels = page.locator(
      "[data-agent-call-trigger] .agent-execution-status",
    )
    await expect(labels).toHaveCount(3)
    const geometry = await labels.evaluateAll((elements) =>
      elements.map((element) => {
        const bounds = element.getBoundingClientRect()
        return { right: bounds.right, height: bounds.height }
      }),
    )
    assert(
      Math.max(...geometry.map((value) => value.right)) -
        Math.min(...geometry.map((value) => value.right)) <=
        2,
    )
    assert(
      Math.max(...geometry.map((value) => value.height)) -
        Math.min(...geometry.map((value) => value.height)) <=
        1,
    )
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    )
    await page.screenshot({
      path: `/tmp/llm4ad-state-alignment-${width}.png`,
    })
  }
  assert.deepEqual(errors, [])
})

test("running and failed tool badges remain visible green and red in both themes and languages", async () => {
  for (const language of ["en", "zh"]) {
    const { page, errors } = await open(
      {
        leafLifecycle: true,
        messages: [
          tool("active-call", { ordinal: 1, status: "running" }),
          tool("failed-call", { ordinal: 2, status: "failed" }),
        ],
      },
      language,
    )
    for (const dark of [false, true]) {
      await page.evaluate((value) => {
        document.documentElement.classList.toggle("dark", value)
      }, dark)
      for (const [selector, state, green] of [
        ["[data-agent-run-trigger]", "running", true],
        ['[data-tool-call-id="active-call"]', "running", true],
        ["[data-agent-run-trigger]", "failed", false],
        ['[data-tool-call-id="failed-call"]', "failed", false],
      ] as const) {
        const badge = page.locator(
          `${selector} [data-slot="badge"][data-state="${state}"]`,
        )
        await expect(badge).toBeVisible()
        await expect(badge).toContainText(
          language === "zh"
            ? green
              ? "运行中"
              : "失败"
            : green
              ? "Running"
              : "Failed",
        )
        await expect
          .poll(() =>
            badge.evaluate((element, success) => {
              const context = document.createElement("canvas").getContext("2d")!
              context.fillStyle = getComputedStyle(element).backgroundColor
              context.fillRect(0, 0, 1, 1)
              const [red, green, blue, alpha] = context.getImageData(
                0,
                0,
                1,
                1,
              ).data
              return (
                alpha === 255 &&
                (success
                  ? green > red * 1.4 && green > blue * 1.4
                  : red > green * 1.4 && red > blue * 1.4)
              )
            }, green),
          )
          .toBe(true)
      }
      await page.screenshot({
        path: `/tmp/llm4ad-execution-badges-${language}-${dark ? "dark" : "light"}.png`,
      })
    }
    assert.deepEqual(errors, [])
  }
})

test("official tool composition folds distinct mixed calls, escapes unknown names and retains complete details/copy", async () => {
  const end = "END-OF-ORIGINAL-OUTPUT"
  const output = "Full output evidence.\n".repeat(300) + end
  const { page, errors } = await open({
    messages: [
      tool("a", { ordinal: 1, input: { file_path: "proposal.typ" } }),
      tool("b", {
        ordinal: 2,
        tool_name: "mcp__unknown__<img onerror=alert(1)>",
        status: "failed",
        content: output,
      }),
      tool("result-a", {
        ordinal: 3,
        kind: "tool_result",
        tool_use_id: "a",
        content: "Result A",
      }),
    ],
  })
  const trigger = page.locator("[data-agent-run-trigger]")
  await expect(trigger).toHaveCount(1)
  await expect(trigger).toContainText("2 tool calls")
  await expect(page.locator(".agent-activity-body")).toHaveCount(0)
  await trigger.press("Enter")
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator("[data-agent-call]")).toHaveCount(2)
  await expect(page.locator(".agent-activity-entry")).toHaveCount(0)
  await expect(page.getByText("Read files", { exact: true })).toBeVisible()
  await expect(page.locator("img")).toHaveCount(0)
  await page
    .locator('[data-tool-call-id="b"] [data-agent-call-trigger]')
    .click()
  await expect(page.locator(".agent-activity-entry")).toHaveCount(1)
  const code = page.locator("[data-slot=code-block]").filter({ hasText: end })
  await expect(code).toBeHidden()
  await page.locator('[data-tool-call-id="b"] summary').click()
  await expect(code.locator("pre")).toHaveText(output)
  await code.getByRole("button", { name: "Copy message", exact: true }).click()
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    output,
  )
  await expect(page.getByRole("alert")).toHaveCount(0)
  assert.deepEqual(errors, [])
})

test("questionnaire preserves comma choices as arrays, prevents double answers and retains readonly server outcome", async () => {
  const { page, errors } = await open({ messages: [requestRow()] })
  await page.evaluate("window.answerMode='hold'")
  await page.getByRole("checkbox", { name: "A,B", exact: true }).check()
  await page.getByRole("checkbox", { name: "C", exact: true }).check()
  await page.getByRole("button", { name: "Next", exact: true }).click()
  await page
    .locator("[data-slot=questionnaire-input]:visible")
    .fill("A complete free text reason")
  await page
    .getByRole("button", { name: "Submit answer", exact: true })
    .dblclick()
  await expect
    .poll(() => page.evaluate("window.elementsEvidence.answers.length"))
    .toBe(1)
  const answer = await page.evaluate(
    "window.elementsEvidence.answers[0].answer",
  )
  assert.deepEqual(answer, {
    answers: {
      "Which evidence?": ["A,B", "C"],
      "Why?": "A complete free text reason",
    },
  })
  await page.evaluate("window.answerRelease()")
  await props(page, {
    messages: [requestRow({ ...request, state: "answered", answer })],
  })
  await expect(page.locator("[data-interaction-state=answered]")).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Submit answer", exact: true }),
  ).toHaveCount(0)
  await expect(
    page.getByText("A complete free text reason", { exact: true }),
  ).toBeVisible()
  assert.deepEqual(errors, [])
})

test("rejected answers stay visible and retryable; interrupted approvals never submit", async () => {
  const approval = {
    id: "approval",
    turn_id: "turn",
    tool_name: "ExitPlanMode",
    state: "pending",
    input: { plan: "Full original plan" },
  }
  const { page, errors } = await open({ messages: [requestRow(approval)] })
  await page.evaluate("window.answerMode='reject'")
  await page.getByRole("button", { name: "Approve", exact: true }).click()
  await expect(page.getByRole("alert")).toHaveText(
    "Answer rejected by the server",
  )
  await expect(
    page.getByRole("button", { name: "Approve", exact: true }),
  ).toBeEnabled()
  await props(page, {
    messages: [requestRow({ ...approval, state: "interrupted" })],
  })
  await expect(
    page.locator("[data-interaction-state=interrupted]"),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Approve", exact: true }),
  ).toHaveCount(0)
  assert.equal(await page.evaluate("window.elementsEvidence.answers.length"), 1)
  assert.deepEqual(errors, [])
})

test("verified owner enrichment keeps lifted pending choices mounted and pinned independently", async () => {
  const one = { ...request, input: { questions: [request.input.questions[0]] } }
  const { page, errors } = await open({ messages: [requestRow(one)] })
  await page.getByRole("checkbox", { name: "A,B", exact: true }).check()
  const rows = [
    tool("spawn", { tool_name: "Agent", ordinal: 1 }),
    {
      id: "agent:child",
      role: "assistant",
      kind: "agent",
      task_id: "child",
      task_type: "local_agent",
      tool_use_id: "spawn",
      turn_id: "turn",
      parent_tool_use_id: null,
      status: "running",
      content: "Review the evidence",
      ordinal: 2,
    },
    requestRow({ ...one, parent_tool_use_id: "spawn" }),
    ...Array.from({ length: 90 }, (_, i) => ({
      id: `later-${i}`,
      role: "assistant",
      ordinal: i + 10,
      turn_id: "turn",
      content: `Later result ${i}.\n\nFull evidence.`,
    })),
  ]
  await props(page, { messages: rows })
  await expect(page.locator("[data-interaction-id=question]")).toHaveCount(1)
  await expect(
    page.locator("[data-task-id=child] [data-interaction-id=question]"),
  ).toHaveCount(0)
  await expect(
    page.getByText("From Review the evidence", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  await page
    .getByRole("button", { name: "Fixture latest", exact: true })
    .click()
  await layout(page)
  await expect(
    page.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  await expect
    .poll(() => page.locator("[data-agent-row]").count())
    .toBeLessThan(50)
  await page.evaluate("window.answerMode='hold'")
  await page.getByRole("button", { name: "Submit answer", exact: true }).click()
  await expect
    .poll(() => page.evaluate("window.elementsEvidence.answers.length"))
    .toBe(1)
  await props(page, {
    messages: [
      requestRow(one),
      ...rows.filter((row) => String(row.id).startsWith("later-")),
    ],
  })
  await expect(
    page.locator('[data-slot="questionnaire-submit"]'),
  ).toBeDisabled()
  assert.equal(await page.evaluate("window.elementsEvidence.answers.length"), 1)
  assert.deepEqual(errors, [])
})

test("message edit preserves native callback identity and pins controlled inline content", async () => {
  const original = {
    id: "original-user",
    role: "user",
    kind: "text",
    native_message_id: "native-uuid",
    turn_id: "turn",
    ordinal: 0,
    content: "Original request",
  }
  const { page, errors } = await open({
    messages: [
      original,
      {
        id: "answer",
        role: "assistant",
        ordinal: 1,
        content: "Use [the source](proposal.typ).",
      },
    ],
  })
  await page.getByRole("button", { name: "the source", exact: true }).click()
  assert.deepEqual(await page.evaluate("window.elementsEvidence.artifacts"), [
    "proposal.typ",
  ])
  await page.getByRole("button", { name: "Edit message", exact: true }).click()
  const inline = page.getByRole("textbox", {
    name: "Inline draft",
    exact: true,
  })
  await expect(inline).toHaveValue("Original request")
  await inline.fill("Unsubmitted edited request")
  await props(page, {
    messages: [
      original,
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `line-${i}`,
        role: "assistant",
        ordinal: i + 1,
        content: `Long history ${i}.\n\nEvidence and explanation.`,
      })),
    ],
  })
  await page
    .getByRole("button", { name: "Fixture latest", exact: true })
    .click()
  await layout(page)
  await expect(inline).toHaveValue("Unsubmitted edited request")
  const edit = await page.evaluate("window.elementsEvidence.edits[0]")
  assert.equal(edit.native_message_id, "native-uuid")
  assert.deepEqual(errors, [])
})

test("official commands restore an offscreen keyset anchor through prepend and measured earlier growth", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    id: `history-${i}`,
    role: "assistant",
    kind: "text",
    ordinal: i,
    turn_id: "turn",
    content: `Saved message ${i}.\n\nThe research evidence is preserved.`,
  }))
  const { page, errors } = await open({ messages: rows })
  await expect(page.locator("[data-agent-row=history-99]")).toBeInViewport()
  await layout(page)
  await page.evaluate(
    "window.elementsHandle.restore({messageId:'history-25',offset:24})",
  )
  await expect
    .poll(() => page.evaluate("window.elementsHandle.restoring()"))
    .toBe(false)
  const viewport = page.getByRole("log", {
    name: "Elements history",
    exact: true,
  })
  const target = page.locator("[data-agent-row=history-25]")
  await expect
    .poll(async () =>
      Math.abs(
        (await target.boundingBox())!.y -
          (await viewport.boundingBox())!.y -
          24,
      ),
    )
    .toBeLessThanOrEqual(2)
  const anchor = await page.evaluate("window.elementsHandle.capture()")
  const prefix = Array.from({ length: 12 }, (_, i) => ({
    id: `prefix-${i}`,
    role: "assistant",
    ordinal: i - 12,
    content: `Older source ${i}.\n\nEarlier evidence.`,
  }))
  await props(page, { messages: [...prefix, ...rows] })
  await page.evaluate((value) => {
    ;(window as any).elementsHandle.restore(value)
  }, anchor)
  await expect
    .poll(() => page.evaluate("window.elementsHandle.restoring()"))
    .toBe(false)
  const anchored = page.locator(`[data-agent-row="${anchor.messageId}"]`)
  await expect
    .poll(async () =>
      Math.abs(
        (await anchored.boundingBox())!.y -
          (await viewport.boundingBox())!.y -
          anchor.offset,
      ),
    )
    .toBeLessThanOrEqual(2)
  const changed = rows.map((row) =>
    row.id === "history-24"
      ? { ...row, content: "Measured earlier output.\n\n".repeat(35) }
      : row,
  )
  await props(page, { messages: [...prefix, ...changed] })
  await layout(page)
  await expect
    .poll(async () =>
      Math.abs(
        (await anchored.boundingBox())!.y -
          (await viewport.boundingBox())!.y -
          anchor.offset,
      ),
    )
    .toBeLessThanOrEqual(2)
  await expect
    .poll(() => page.locator("[data-agent-row]").count())
    .toBeLessThan(50)
  assert.deepEqual(errors, [])
})

test("a fitting collapsed disclosure preserves its header anchor when opening creates overflow", async () => {
  const { page, errors } = await open({
    messages: [
      tool("fit-tool", { content: "Original long output.\n".repeat(150) }),
      {
        id: "after-fit",
        role: "assistant",
        turn_id: "turn",
        parent_tool_use_id: null,
        content: "A concise response.",
      },
    ],
  })
  await page.setViewportSize({ width: 1280, height: 420 })
  const history = page.getByRole("log", {
    name: "Elements history",
    exact: true,
  })
  await expect
    .poll(() =>
      history.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeLessThanOrEqual(2)
  const trigger = page.locator("[data-agent-call-trigger]")
  const before = (await trigger.boundingBox())!.y
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await layout(page)
  await expect
    .poll(() =>
      history.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(100)
  await expect
    .poll(() => page.evaluate("window.elementsHandle.restoring()"))
    .toBe(false)
  await expect
    .poll(async () => Math.abs((await trigger.boundingBox())!.y - before))
    .toBeLessThanOrEqual(2)
  assert.deepEqual(errors, [])
})

test("reasoning uses only its native status while the same turn awaits answers in English and Chinese", async () => {
  for (const language of ["en", "zh"] as const) {
    const labels =
      language === "zh"
        ? { thought: "思考过程", thinking: "正在思考", running: "运行中" }
        : { thought: "Thought", thinking: "Thinking", running: "Running" }
    const reasoning = {
      id: "earlier-reasoning",
      role: "assistant",
      kind: "thinking",
      turn_id: "turn",
      parent_tool_use_id: null,
      content: "Earlier reasoning before requesting evidence.",
    }
    const { page, errors } = await open(
      {
        activeTurnId: "turn",
        messages: [reasoning, requestRow()],
      },
      language,
    )
    const trigger = page
      .locator(".agent-activity[data-kind=thinking]")
      .locator("[data-agent-disclosure]")
    const pending = page.locator("[data-interaction-state=pending]")
    for (const status of [undefined, "running", "completed"] as const) {
      if (status)
        await props(page, {
          messages: [{ ...reasoning, status }, requestRow()],
        })
      const running = status === "running"
      await expect(trigger).toContainText(
        running ? labels.thinking : labels.thought,
      )
      await expect(
        trigger.getByText(labels.running, { exact: true }),
      ).toHaveCount(0)
      await expect(trigger.locator(".agent-execution-status")).toHaveCount(0)
      await expect(trigger.locator("svg.animate-spin")).toHaveCount(0)
      await expect(pending).toBeVisible()
      await expect(
        pending.getByRole("checkbox", { name: "A,B", exact: true }),
      ).toBeVisible()
    }
    assert.deepEqual(await page.evaluate("window.elementsEvidence.answers"), [])
    assert.deepEqual(errors, [])
  }
})

test("current official reasoning lifecycle follows native status and retains both reader overrides", async () => {
  for (const language of ["en", "zh"] as const) {
    const reasoning = {
      id: "streaming-reasoning",
      role: "assistant",
      kind: "thinking",
      turn_id: "turn",
      parent_tool_use_id: null,
      content: `Readable native reasoning as it arrives.\n${"Measured evidence remains readable.\n".repeat(45)}`,
    }
    const { page, errors } = await open(
      { leafLifecycle: true, activeTurnId: "turn", messages: [reasoning] },
      language,
    )
    const activity = page.locator(".agent-activity[data-kind=thinking]")
    const trigger = activity.locator("[data-agent-disclosure]")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await props(page, { messages: [{ ...reasoning, status: "running" }] })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(activity.locator(".agent-activity-body")).toContainText(
      reasoning.content,
    )
    assert.equal(
      await activity.locator(".agent-activity-body").evaluate((element) => {
        const style = getComputedStyle(element)
        return style.maxHeight === "none" && style.overflowY === "visible"
      }),
      true,
    )
    await activity
      .getByRole("button", {
        name: language === "zh" ? "复制消息" : "Copy message",
        exact: true,
      })
      .click()
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(reasoning.content)
    assert.equal(await page.evaluate("window.elementsEvidence.reading"), 0)
    await props(page, { messages: [{ ...reasoning, status: "completed" }] })
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await props(page, { messages: [{ ...reasoning, status: "running" }] })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await trigger.press("Enter")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await props(page, {
      leafEpoch: 1,
      messages: [
        {
          ...reasoning,
          status: "running",
          content: `${reasoning.content} More.`,
        },
      ],
    })
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await props(page, { messages: [{ ...reasoning, status: "completed" }] })
    await trigger.press("Space")
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await props(page, { messages: [{ ...reasoning, status: "running" }] })
    await props(page, {
      leafEpoch: 2,
      messages: [{ ...reasoning, status: "completed" }],
    })
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    assert.equal(await page.evaluate("window.elementsEvidence.reading"), 2)
    const historical = await open(
      {
        leafLifecycle: true,
        activeTurnId: "turn",
        messages: [{ ...reasoning, status: "completed" }],
      },
      language,
    )
    await expect(
      historical.page.locator("[data-agent-disclosure]"),
    ).toHaveAttribute("aria-expanded", "false")
    assert.deepEqual(errors, [])
    assert.deepEqual(historical.errors, [])
  }
})

test("current official tool group opens for native running calls and collapses only without reader override", async () => {
  const reasoning = {
    id: "group-reasoning",
    role: "assistant",
    kind: "thinking",
    turn_id: "turn",
    parent_tool_use_id: null,
    status: "running",
    content:
      "Compare the reported measurements with the original files.\nKeep the two tool calls distinct and inspect their complete results.",
  }
  const calls = [
    tool("lifecycle-read", {
      status: "running",
      input: { file_path: "evaluator.py" },
      content: "Native read output",
    }),
    tool("lifecycle-grep", {
      tool_name: "Grep",
      status: "running",
      input: { pattern: "objective|score" },
      content: "Native search output",
    }),
  ]
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [reasoning, ...calls],
  })
  const activity = page.locator("[data-agent-run]")
  const trigger = activity.locator("[data-agent-run-trigger]")
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(trigger).toContainText("2 tool calls")
  await expect(activity.locator("[data-tool-call-id]")).toHaveCount(2)
  await expect(activity.locator("pre")).toHaveCount(0)
  await layout(page)
  await page.locator(".agent-history-content").screenshot({
    path: "/tmp/llm4ad-agent-trace-streaming.png",
  })
  const completedReasoning = { ...reasoning, status: "completed" }
  await props(page, {
    messages: [
      completedReasoning,
      { ...calls[0], status: "completed" },
      calls[1],
    ],
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  const completed = calls.map((call) => ({ ...call, status: "completed" }))
  await props(page, { messages: [completedReasoning, ...completed] })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(
    page.locator(".agent-activity[data-kind=thinking] [data-agent-disclosure]"),
  ).toHaveAttribute("aria-expanded", "false")
  await layout(page)
  await page.locator(".agent-history-content").screenshot({
    path: "/tmp/llm4ad-agent-trace-settled.png",
  })
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await props(page, { messages: [completedReasoning, ...calls] })
  await props(page, { messages: [completedReasoning, ...completed] })
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await trigger.click()
  await props(page, { leafEpoch: 1, messages: [completedReasoning, ...calls] })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  assert.equal(await page.evaluate("window.elementsEvidence.reading"), 2)
  const separator = {
    id: "group-separator",
    role: "assistant",
    content: "A separate observation divides the tool runs.",
  }
  const left = [completed[0], tool("left-extra")]
  const right = [completed[1], tool("right-extra")]
  await props(page, { messages: [...left, separator, ...right] })
  const separate = page.locator("[data-agent-run-trigger]")
  await expect(separate).toHaveCount(2)
  await separate.nth(0).click()
  await separate.nth(1).click()
  await separate.nth(1).click()
  await props(page, { messages: [...left, ...right] })
  await expect(activity).toHaveCount(1)
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await props(page, { messages: [...left, separator, ...right] })
  await separate.nth(0).click()
  await separate.nth(0).click()
  await props(page, { messages: [...left, ...right] })
  await expect(activity).toHaveCount(1)
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  assert.deepEqual(errors, [])
})

test("a lifted subagent questionnaire stays actionable through native completion and manual task collapse", async () => {
  const spawn = tool("lifecycle-spawn", {
    tool_name: "Agent",
    status: "completed",
    ordinal: 1,
  })
  const task = {
    id: "agent:lifecycle-child",
    role: "assistant",
    kind: "agent",
    task_id: "lifecycle-child",
    task_type: "local_agent",
    tool_use_id: "lifecycle-spawn",
    turn_id: "turn",
    parent_tool_use_id: null,
    status: "running",
    content: "Compare the evidence",
    ordinal: 2,
  }
  const question = { ...request, parent_tool_use_id: "lifecycle-spawn" }
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [spawn, task, requestRow(question)],
  })
  const activity = page.locator(".agent-activity[data-task-id=lifecycle-child]")
  const trigger = activity.locator(":scope > [data-agent-disclosure]")
  await expect(trigger).toContainText("Subagent")
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  const questionCard = page.locator("[data-interaction-state=pending]")
  await questionCard.getByRole("checkbox", { name: "A,B", exact: true }).check()
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await props(page, {
    messages: [spawn, { ...task, status: "completed" }, requestRow(question)],
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(
    questionCard.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  await props(page, {
    messages: [
      spawn,
      { ...task, status: "completed" },
      requestRow({
        ...question,
        state: "answered",
        answer: { answers: { "Which evidence?": ["A,B"], "Why?": "Verified" } },
      }),
    ],
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await trigger.click()
  await expect(
    activity.locator("[data-interaction-state=answered]"),
  ).toBeVisible()
  await expect(activity.getByRole("checkbox")).toHaveCount(0)
  assert.deepEqual(await page.evaluate("window.elementsEvidence.answers"), [])
  assert.deepEqual(errors, [])
})

test("a connected mixed-tool run has two independent lazy disclosure levels", async () => {
  const output = "Complete original output.\n".repeat(200)
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [
      tool("trace-a", {
        parent_tool_use_id: undefined,
        status: "running",
        input: { file_path: "src/evaluator.py\nFull original second line" },
        content: output,
      }),
      tool("trace-b", {
        parent_tool_use_id: "unlinked-a",
        tool_name: "Grep",
        status: "running",
        input: { pattern: "best_score\nPreserved pattern continuation" },
        content: "Second complete output",
      }),
      tool("trace-c", {
        parent_tool_use_id: "unlinked-b",
        tool_name: "Bash",
        status: "completed",
        input: {
          path: "11111111-2222-4333-8444-555555555555",
          command: "pytest tests/test_evaluator.py",
        },
        content: "Third complete output",
      }),
    ],
  })
  const run = page.locator("[data-agent-run]")
  await expect(run).toHaveCount(1)
  await expect(run).toHaveAttribute("data-call-count", "3")
  await expect(run.locator("[data-agent-run-trigger]")).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  const calls = run.locator("[data-agent-call]")
  await expect(calls).toHaveCount(3)
  const listOverflow = await run.evaluate((element) => {
    const list = element.querySelector(".agent-trace-list")!
    return (
      list.getBoundingClientRect().right - element.getBoundingClientRect().right
    )
  })
  assert(
    listOverflow <= 1,
    `Connected tool list overflows by ${listOverflow}px`,
  )
  await expect(run.locator("pre")).toHaveCount(0)
  for (const call of await calls.all())
    await expect(call.locator("[data-agent-call-trigger]")).toHaveAttribute(
      "aria-expanded",
      "false",
    )
  const first = run.locator('[data-tool-call-id="trace-a"]')
  await expect(first.locator("[data-agent-call-trigger]")).toContainText(
    "src/evaluator.py",
  )
  await expect(first.locator("[data-agent-call-trigger]")).not.toContainText(
    "Full original second line",
  )
  await expect(
    run.locator('[data-tool-call-id="trace-b"] [data-agent-call-trigger]'),
  ).toContainText("best_score")
  await expect(
    run.locator('[data-tool-call-id="trace-c"] [data-agent-call-trigger]'),
  ).toContainText("pytest tests/test_evaluator.py")
  await expect(
    run.locator('[data-tool-call-id="trace-c"] [data-agent-call-trigger]'),
  ).not.toContainText("11111111-2222-4333-8444-555555555555")
  await first.locator("[data-agent-call-trigger]").press("Enter")
  await expect(first.locator("[data-agent-call-content]")).toBeVisible()
  await expect(first.locator("pre").last()).toHaveText(output)
  await expect(first.locator("pre").first()).toContainText(
    "Full original second line",
  )
  await expect(run.locator("[data-agent-call-content]")).toHaveCount(1)
  await run.locator("[data-agent-run-trigger]").click()
  await expect(run.locator("[data-agent-call]")).toHaveCount(0)
  await run.locator("[data-agent-run-trigger]").click()
  await expect(first.locator("[data-agent-call-trigger]")).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  await expect(
    run.locator('[data-tool-call-id="trace-b"] [data-agent-call-trigger]'),
  ).toHaveAttribute("aria-expanded", "false")
  assert.deepEqual(errors, [])
})

test("a pending question remains outside a manually closed verified task", async () => {
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [
      tool("trace-spawn", { tool_name: "Agent" }),
      {
        id: "trace-task",
        role: "assistant",
        kind: "agent",
        task_id: "trace-owner",
        task_type: "local_agent",
        tool_use_id: "trace-spawn",
        turn_id: "turn",
        status: "running",
        content: "Verify the evidence",
      },
      requestRow({ ...request, parent_tool_use_id: "trace-spawn" }),
    ],
  })
  const task = page.locator('.agent-activity[data-task-id="trace-owner"]')
  await task.locator(":scope > [data-agent-disclosure]").click()
  await expect(
    task.locator(":scope > [data-agent-disclosure]"),
  ).toHaveAttribute("aria-expanded", "false")
  const question = page.locator("[data-interaction-state=pending]")
  await expect(question).toBeVisible()
  await expect(task.locator("[data-interaction-state]")).toHaveCount(0)
  await expect(
    page.getByText("From Verify the evidence", { exact: true }),
  ).toBeVisible()
  await question.getByRole("checkbox", { name: "A,B", exact: true }).check()
  await expect(
    question.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  assert.deepEqual(await page.evaluate("window.elementsEvidence.answers"), [])
  assert.deepEqual(errors, [])
})

test("brief-only tasks do not fabricate a result or reserve empty detail sections", async () => {
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [
      {
        id: "legacy-brief",
        role: "assistant",
        kind: "agent",
        task_id: "legacy-brief",
        turn_id: "turn",
        status: "completed",
        content: "Inspect evaluation reliability",
      },
    ],
  })
  const task = page.locator('.agent-activity[data-task-id="legacy-brief"]')
  await expect(task.locator(":scope > [data-agent-disclosure]")).toHaveCount(0)
  await expect(task.locator("[data-agent-task-brief]")).toHaveText(
    "Inspect evaluation reliability",
  )
  await expect(task.getByText("Result", { exact: true })).toHaveCount(0)
  await expect(task.locator(".agent-trace-list")).toHaveCount(0)
  await expect(task.locator("[data-agent-task-result]")).toHaveCount(0)
  await expect(task.locator(".agent-subagent-unavailable")).toBeVisible()
  for (const status of ["running", "pending"]) {
    await props(page, {
      messages: [
        {
          id: "legacy-brief",
          role: "assistant",
          kind: "agent",
          task_id: "legacy-brief",
          turn_id: "turn",
          status,
          content: "Inspect evaluation reliability",
        },
      ],
    })
    await expect(task.locator(".agent-subagent-unavailable")).toHaveCount(0)
  }
  assert.deepEqual(errors, [])
})

test("verified legacy Agent results render full Markdown and fit the connected column on desktop and mobile", async () => {
  const fixture = JSON.parse(
    await readFile(
      join(root, "tests/fixtures/agent-subagent-results.json"),
      "utf8",
    ),
  )
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: fixture.messages,
  })
  const task = page.locator('.agent-activity[data-task-id="verified-agent-a"]')
  await task.locator(":scope > [data-agent-disclosure]").click()
  await expect(task.locator("[data-agent-call]")).toHaveCount(47)
  const result = task.locator("[data-agent-task-result]")
  await expect(task.getByText("Subagent", { exact: true })).toBeVisible()
  await expect(task.locator("[data-agent-task-step-count]")).toHaveText(
    "46 steps",
  )
  await expect(result.getByText("Result", { exact: true })).toBeVisible()
  await expect(
    result.getByText("Agent response", { exact: true }),
  ).toBeVisible()
  await expect(task.getByText("Linked activity", { exact: true })).toBeVisible()
  await expect(result).toHaveAttribute(
    "data-result-source",
    "native-agent-tool-result",
  )
  await expect(result).toContainText("FINAL-RESULT-A")
  await expect(result).not.toContainText(
    "Original full synthetic launch prompt",
  )
  const expectedResult = JSON.parse(
    fixture.messages.find((row: { id: string }) => row.id === "launch-row-a")
      .content,
  ).content[0].text
  await result
    .getByRole("button", { name: "Copy message", exact: true })
    .click()
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(expectedResult)
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 720 })
    await layout(page)
    const overflow = await task.evaluate((element) => {
      const owner = element.getBoundingClientRect()
      const lists = [
        ...element.querySelectorAll<HTMLElement>(".agent-trace-list"),
      ]
      return Math.max(
        0,
        ...lists.map(
          (list) => list.getBoundingClientRect().right - owner.right,
        ),
      )
    })
    assert(
      overflow <= 1,
      `Task children overflow by ${overflow}px at ${width}px`,
    )
  }
  await page.goto(`${origin}/elements-ui?lang=zh`)
  await task.locator(":scope > [data-agent-disclosure]").click()
  await expect(task.getByText("子代理", { exact: true })).toBeVisible()
  await expect(task.locator("[data-agent-task-step-count]")).toHaveText(
    "46 个步骤",
  )
  await expect(result.getByText("结果", { exact: true })).toBeVisible()
  await expect(result.getByText("子代理返回", { exact: true })).toBeVisible()
  await expect(task.getByText("关联执行记录", { exact: true })).toBeVisible()
  await result.getByRole("button", { name: "复制消息", exact: true }).click()
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(expectedResult)
  assert.deepEqual(errors, [])
})

test("the native positive fixture retains all calls and pending choices when missing legacy links are recovered", async () => {
  const fixture = JSON.parse(
    await readFile(
      join(root, "tests/fixtures/agent-subagent-native-positive.json"),
      "utf8",
    ),
  )
  const firstTask = fixture.messages.find(
    (row: { id: string }) => row.id === "identity-046",
  )
  const question = {
    ...request,
    turn_id: firstTask.turn_id,
    parent_tool_use_id: "identity-044",
  }
  const questionRow = { ...requestRow(question), turn_id: firstTask.turn_id }
  const before = fixture.messages.map((row: { id: string }) =>
    row.id === "identity-044" || row.id === "identity-045"
      ? {
          ...row,
          content:
            "Earlier loaded history has no recognized Agent response yet.",
        }
      : row,
  )
  const { page, errors } = await open({
    leafLifecycle: true,
    messages: [...before, questionRow],
  })
  await page.getByRole("checkbox", { name: "A,B", exact: true }).check()
  await props(page, { messages: [...fixture.messages, questionRow] })
  await expect(
    page.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  const tasks = page.locator(".agent-subagent-card")
  await expect(tasks).toHaveCount(2)
  for (const task of await tasks.all())
    await task.locator(":scope > [data-agent-disclosure]").click()
  for (const trigger of await page.locator("[data-agent-run-trigger]").all())
    if ((await trigger.getAttribute("aria-expanded")) === "false")
      await trigger.click()
  await expect(page.locator("[data-agent-call]")).toHaveCount(112)
  await expect(page.locator("[data-agent-call-content]")).toHaveCount(0)
  const expectedIds = fixture.messages
    .filter((row: { kind?: string }) => row.kind === "tool")
    .map((row: { tool_use_id: string }) => row.tool_use_id)
    .sort()
  const actualIds = await page
    .locator("[data-tool-call-id]")
    .evaluateAll((elements) =>
      elements
        .map((element) => (element as HTMLElement).dataset.toolCallId)
        .sort(),
    )
  assert.deepEqual(actualIds, expectedIds)
  await expect(
    page.locator('[data-task-id="identity-047"] [data-agent-task-step-count]'),
  ).toHaveAttribute("data-agent-task-step-count", "46")
  await expect(
    page.locator('[data-task-id="identity-049"] [data-agent-task-step-count]'),
  ).toHaveAttribute("data-agent-task-step-count", "51")
  const first = page.locator('.agent-activity[data-task-id="identity-047"]')
  await first.evaluate((element) => element.scrollIntoView({ block: "start" }))
  await layout(page)
  await page.screenshot({
    path: "/tmp/llm4ad-subagent-native-positive-desktop.png",
    fullPage: false,
  })
  await page.setViewportSize({ width: 360, height: 720 })
  await first.evaluate((element) => element.scrollIntoView({ block: "start" }))
  await layout(page)
  await page.screenshot({
    path: "/tmp/llm4ad-subagent-native-positive-mobile.png",
    fullPage: false,
  })
  await first.locator(":scope > [data-agent-disclosure]").click()
  await expect(
    page.getByRole("checkbox", { name: "A,B", exact: true }),
  ).toBeChecked()
  await expect(first.locator("[data-interaction-state]")).toHaveCount(0)
  assert.deepEqual(await page.evaluate("window.elementsEvidence.answers"), [])
  assert.deepEqual(errors, [])
})

test("a large virtualized task measures collapse and resize without a following-row blank gap", async () => {
  const fixture = JSON.parse(
    await readFile(
      join(root, "tests/fixtures/agent-subagent-results.json"),
      "utf8",
    ),
  )
  const launch = fixture.messages.find(
    (row: { id: string }) => row.id === "launch-row-a",
  )
  const resultText = JSON.parse(launch.content).content[0].text
  const messages = fixture.messages.map((row: { id: string }) =>
    row.id === "task-row-a"
      ? {
          ...row,
          tool_use_id: "verified-launch-a",
          task_type: "local_agent",
          content: resultText,
        }
      : row,
  )
  const { page, errors } = await open({ messages })
  await page.evaluate(
    "window.elementsHandle.restore({messageId:'task-row-a',target:'row',offset:24})",
  )
  await expect
    .poll(() => page.evaluate("window.elementsHandle.restoring()"))
    .toBe(false)
  const task = page.locator('.agent-activity[data-task-id="verified-agent-a"]')
  const row = page.locator('[data-agent-row="task-row-a"]')
  const trigger = task.locator(":scope > [data-agent-disclosure]")
  const history = page.getByRole("log", {
    name: "Elements history",
    exact: true,
  })
  const metrics: unknown[] = []
  const capture = async (phase: string) => {
    const values = await row.evaluate((element) => {
      const index = Number((element as HTMLElement).dataset.index)
      const rect = element.getBoundingClientRect()
      const next = document.querySelector<HTMLElement>(
        `[data-index="${index + 1}"]`,
      )
      const following = next?.getBoundingClientRect()
      const diagnostic = (window as any).__subagentVirtualAudit
      const cached = diagnostic?.virtualizer.getMeasurements()?.[index]
      return {
        index,
        height: rect.height,
        followingGap: following ? following.top - rect.bottom : null,
        cachedHeight: cached?.size ?? null,
        scrollHeight: element.closest('[role="log"]')?.scrollHeight,
      }
    })
    metrics.push({ phase, ...values })
    return values
  }
  await trigger.click()
  await expect
    .poll(async () => (await row.boundingBox())!.height)
    .toBeGreaterThan(1000)
  await capture("expanded")
  const start = await history.evaluate((element) => element.scrollTop)
  await history.hover()
  await page.mouse.wheel(0, 900)
  await expect
    .poll(() => history.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(start + 100)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await layout(page)
  await expect
    .poll(async () => Math.abs((await capture("collapsed")).followingGap! - 18))
    .toBeLessThanOrEqual(2)
  await page.setViewportSize({ width: 360, height: 720 })
  await layout(page)
  await expect
    .poll(async () => Math.abs((await capture("resized")).followingGap! - 18))
    .toBeLessThanOrEqual(2)
  await writeFile(
    "/tmp/llm4ad-subagent-virtual-geometry.json",
    JSON.stringify(metrics, null, 2),
  )
  assert.deepEqual(errors, [])
})

test("a late Agent result appends without moving a paused member and appears first on reopening", async () => {
  const fixture = JSON.parse(
    await readFile(
      join(root, "tests/fixtures/agent-subagent-results.json"),
      "utf8",
    ),
  )
  const initial = fixture.messages.map((row: { id: string }) =>
    row.id === "launch-row-a"
      ? { ...row, status: "running", content: undefined }
      : row.id === "task-row-a"
        ? {
            ...row,
            status: "running",
            task_type: "local_agent",
            tool_use_id: "verified-launch-a",
          }
        : row,
  )
  const { page, errors } = await open({ messages: initial })
  const task = page.locator('.agent-activity[data-task-id="verified-agent-a"]')
  const trigger = task.locator(":scope > [data-agent-disclosure]")
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await page.evaluate(
    "window.elementsHandle.restore({messageId:'child-030',target:'member',offset:40})",
  )
  await expect
    .poll(() => page.evaluate("window.elementsHandle.restoring()"))
    .toBe(false)
  const anchor = await page.evaluate("window.elementsHandle.capture()")
  assert.match(anchor.messageId, /^child-/)
  const member = page.locator(
    `[data-message-id="${anchor.target === "nested" ? "nested" : "member"}:${anchor.messageId}"]`,
  )
  const history = page.getByRole("log", {
    name: "Elements history",
    exact: true,
  })
  const offset = async () =>
    (await member.boundingBox())!.y - (await history.boundingBox())!.y
  const before = await offset()
  const arrived = initial.map((row: { id: string }) =>
    row.id === "launch-row-a"
      ? fixture.messages.find(
          (source: { id: string }) => source.id === "launch-row-a",
        )
      : row,
  )
  await props(page, { messages: arrived })
  await expect(task.locator("[data-agent-task-result]")).toContainText(
    "FINAL-RESULT-A",
  )
  await layout(page)
  const afterResult = await offset()
  await writeFile(
    "/tmp/llm4ad-subagent-late-result-geometry.json",
    JSON.stringify(
      {
        anchor,
        before,
        afterResult,
        historyTop: await history.evaluate((element) => element.scrollTop),
        taskHeight: (await task.boundingBox())!.height,
      },
      null,
      2,
    ),
  )
  assert(
    (await task.locator("[data-agent-task-result]").boundingBox())!.y >
      (await task.locator("[data-agent-task-execution]").boundingBox())!.y,
  )
  await expect
    .poll(async () => Math.abs((await offset()) - before))
    .toBeLessThanOrEqual(2)
  await props(page, {
    messages: arrived.map((row: { id: string }) =>
      row.id === "task-row-a" ? { ...row, status: "completed" } : row,
    ),
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await layout(page)
  await expect
    .poll(async () => Math.abs((await offset()) - before))
    .toBeLessThanOrEqual(2)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  assert(
    (await task.locator("[data-agent-task-result]").boundingBox())!.y <
      (await task.locator("[data-agent-task-execution]").boundingBox())!.y,
  )
  assert.deepEqual(errors, [])
})

test("repeated tool failures keep each call and protect details in the same scope", async () => {
  const failure = (id: string, ordinal: number, parent: string | null = null) =>
    tool(id, {
      ordinal,
      status: "failed",
      content: "Tool is not approved for this helper agent",
      tool_name: id === "first" ? "ListMcpResourcesTool" : "Edit",
      parent_tool_use_id: parent,
      input: { token: "example-private", path: "sample.md" },
    })
  const { page, errors } = await open(
    {
      messages: [
        failure("first", 1),
        failure("second", 2),
        tool("control", { ordinal: 3, content: "Ordinary successful output." }),
        failure("third", 4),
        failure("different", 5, "other"),
      ],
    },
    "zh",
  )
  await page.locator("[data-agent-run-trigger]").click()
  const group = page.locator("[data-agent-failure-group=helperPermission]")
  await expect(group).toHaveCount(1, { timeout: 2000 })
  await expect(group).toHaveAttribute("data-failure-count", "2")
  await expect(group).toContainText("子代理")
  await expect(page.locator("[data-agent-call]")).toHaveCount(3)
  await group.locator("button").click()
  await expect(page.locator("[data-agent-call]")).toHaveCount(5)
  const call = page.locator('[data-tool-call-id="first"]')
  await expect(call).toContainText("列出可用资源")
  await call.locator("[data-agent-call-trigger]").click()
  await expect(call.locator("details")).toBeVisible()
  assert.doesNotMatch(await call.innerText(), /not approved|example-private/)
  await call.locator("summary").click()
  await expect(
    call.getByText("Tool is not approved for this helper agent", {
      exact: true,
    }),
  ).toBeVisible()
  assert.doesNotMatch((await call.textContent()) ?? "", /example-private/)
  assert.deepEqual(errors, [])
})

test("a subagent groups its own adjacent failed calls and leaves successes accessible", async () => {
  const { page, errors } = await open({
    messages: [
      tool("spawn", { tool_name: "Agent", ordinal: 1 }),
      {
        id: "agent:child",
        role: "assistant",
        kind: "agent",
        task_id: "child",
        task_type: "local_agent",
        tool_use_id: "spawn",
        turn_id: "turn",
        parent_tool_use_id: null,
        status: "completed",
        content: "Review the evidence",
        ordinal: 2,
      },
      ...Array.from({ length: 21 }, (_, i) =>
        tool(`denied-${i}`, {
          ordinal: 3 + i,
          parent_tool_use_id: "spawn",
          status: "failed",
          content: [
            {
              type: "text",
              text: "Tool path is outside the active research stage boundary",
            },
          ],
        }),
      ),
      tool("completed", {
        ordinal: 24,
        parent_tool_use_id: "spawn",
        content: "Available output.",
      }),
    ],
  })
  const task = page.locator("[data-task-id=child]")
  await task.locator("[data-agent-disclosure]").click()
  const group = task.locator("[data-agent-failure-group=path]")
  await expect(group).toHaveAttribute("data-failure-count", "21", {
    timeout: 2000,
  })
  await expect(group.locator("[data-agent-call]")).toHaveCount(0)
  await task
    .locator("[data-tool-call-id=completed] [data-agent-call-trigger]")
    .click()
  await expect(
    task.getByText("Available output.", { exact: true }),
  ).toBeVisible()
  await group.locator("button").click()
  await expect(group.locator("[data-agent-call]")).toHaveCount(21)
  assert.deepEqual(errors, [])
})
