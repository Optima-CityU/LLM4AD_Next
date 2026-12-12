import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import { AgentRuntimeStatusSchema } from "../src/client/schemas.gen.ts"
import type { AgentRuntimeStatus } from "../src/client/types.gen.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
const status = (
  patch: Partial<AgentRuntimeStatus> = {},
): AgentRuntimeStatus => ({
  turn_id: "progress-turn",
  phase: "initializing",
  source: "runtime",
  updated_at: "2026-12-08T03:00:00Z",
  ...patch,
})

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-runtime-progress-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState}from'react';import{createRoot}from'react-dom/client';
    import{AgentRuntimeProgress}from'@/components/AgentBridge/AgentRuntimeProgress';
    import i18n from'@/i18n';import'@/index.css';import'@/components/AgentBridge/AgentBridge.css';
    i18n.changeLanguage(new URLSearchParams(location.search).get('lang')||'en');
    window.progressLanguage=language=>i18n.changeLanguage(language);
    function App(){
      const[props,setProps]=useState({status:null,fallback:'Working…',cancelling:false});
      window.progressProps=patch=>setProps(old=>({...old,...patch}));
      return <main className="agent-bridge" style={{maxWidth:320,margin:'1rem auto',padding:12}}><AgentRuntimeProgress {...props}/></main>
    }
    createRoot(document.getElementById('root')).render(<App/>);
  `,
    "runtime-progress-fixture.tsx",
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
        "react-dom",
        "i18next",
        "react-i18next",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "runtime-progress-fixture",
        resolveId(id) {
          if (id === "virtual:runtime-progress") return "\0runtime-progress"
        },
        load(id) {
          if (id === "\0runtime-progress") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (request.url?.startsWith("/progress-test")) {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__runtime-progress"></script></body></html>',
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
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})
async function setup(language = "en") {
  const context = await browser.newContext({
    viewport: { width: 390, height: 740 },
    reducedMotion: "reduce",
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`${origin}/progress-test?lang=${language}`)
  await expect(page.getByRole("status"))
    .toBeVisible()
    .catch((error) => {
      throw Error(`${error}\n${JSON.stringify(errors)}`)
    })
  return { page, context }
}
async function update(
  page: Page,
  patch: {
    status?: AgentRuntimeStatus | null
    fallback?: string
    cancelling?: boolean
  },
) {
  await page.evaluate(
    (value) =>
      (
        window as unknown as { progressProps: (value: unknown) => void }
      ).progressProps(value),
    patch,
  )
}

for (const language of ["en", "zh"])
  test(`one polite atomic status localizes every verified phase in ${language}`, async () => {
    const { page, context } = await setup(language)
    try {
      const labels =
        language === "en"
          ? {
              initializing: "Starting the assistant…",
              waiting_model: "Waiting for the model…",
              responding: "Responding…",
              thinking: "Thinking…",
              tool_running: "Running a tool…",
              waiting_user: "Waiting for your input…",
              compacting: "Compacting conversation context…",
              retrying: "Retrying the model request…",
              rate_limited: "Model service rate limit reached",
            }
          : {
              initializing: "正在启动助手…",
              waiting_model: "正在等待模型响应…",
              responding: "正在回复…",
              thinking: "正在思考…",
              tool_running: "正在运行工具…",
              waiting_user: "正在等待你的输入…",
              compacting: "正在压缩对话上下文…",
              retrying: "正在重试模型请求…",
              rate_limited: "模型服务请求受限",
            }
      assert.deepEqual(Object.keys(labels), [
        ...AgentRuntimeStatusSchema.properties.phase.enum,
      ])
      const row = page.getByRole("status")
      await expect(row).toHaveAttribute("aria-live", "polite")
      await expect(row).toHaveAttribute("aria-atomic", "true")
      await expect(row).toHaveClass("agent-turn-status")
      for (const phase of AgentRuntimeStatusSchema.properties.phase.enum) {
        await update(page, { status: status({ phase, source: "sdk" }) })
        await expect(row).toHaveText(labels[phase])
        await expect(row).toHaveAttribute("data-runtime-phase", phase)
      }
      await expect(page.locator(".agent-active-dot")).toHaveCount(1)
      await expect(page.locator(".agent-active-dot")).toHaveAttribute(
        "aria-hidden",
        "true",
      )
      await expect(page.getByRole("alert")).toHaveCount(0)
      await expect(page.locator("button,input,select,svg")).toHaveCount(0)
    } finally {
      await context.close()
    }
  })

test("retry facts use only provided official indices, limits, millisecond delays and HTTP status", async () => {
  const { page, context } = await setup()
  try {
    const row = page.getByRole("status")
    await update(page, {
      status: status({
        phase: "retrying",
        source: "sdk",
        retry_attempt: 2,
        max_retries: 4,
        retry_delay_ms: 1250,
        http_status: 429,
      }),
    })
    await expect(row).toContainText("Retry attempt 2")
    await expect(row).toContainText("Retry limit 4")
    await expect(row).toContainText("Retry delay 1,250 ms")
    await expect(row).toContainText("HTTP 429")
    await expect(row).not.toContainText("%")
    await update(page, {
      status: status({ phase: "retrying", retry_attempt: 1 }),
    })
    await expect(row).toContainText("Retry attempt 1")
    await expect(row).not.toContainText("Retry limit")
    await expect(row).not.toContainText("Retry delay")
    await expect(row).not.toContainText("HTTP")
    await update(page, {
      status: status({
        phase: "rate_limited",
        max_retries: 0,
        retry_delay_ms: 0,
      }),
    })
    await expect(row).toContainText("Retry limit 0")
    await expect(row).toContainText("Retry delay 0 ms")
    await expect(row).not.toContainText("Retry attempt")
    await update(page, { status: status({ phase: "retrying" }) })
    await expect(row).toHaveText("Retrying the model request…")
  } finally {
    await context.close()
  }
})

test("schema-bound invalid retry facts are omitted and valid metadata localizes to Chinese", async () => {
  const { page, context } = await setup("zh")
  try {
    const properties = AgentRuntimeStatusSchema.properties
    assert.equal(properties.retry_attempt.anyOf[0].minimum, 1)
    assert.equal(properties.max_retries.anyOf[0].minimum, 0)
    assert.equal(properties.retry_delay_ms.anyOf[0].minimum, 0)
    assert.equal(properties.retry_delay_ms.anyOf[0].type, "number")
    assert.equal(properties.http_status.anyOf[0].minimum, 100)
    assert.equal(properties.http_status.anyOf[0].maximum, 599)
    const row = page.getByRole("status")
    await update(page, {
      status: status({
        phase: "retrying",
        retry_attempt: 0,
        max_retries: -1,
        retry_delay_ms: -1,
        http_status: 600,
      }),
    })
    await expect(row).toHaveText("正在重试模型请求…")
    await update(page, {
      status: status({
        phase: "retrying",
        retry_attempt: 1.5,
        max_retries: 0.5,
        retry_delay_ms: Number.POSITIVE_INFINITY,
        http_status: 99,
      }),
    })
    await expect(row).toHaveText("正在重试模型请求…")
    await update(page, {
      status: status({
        phase: "retrying",
        retry_attempt: 1,
        max_retries: 0,
        retry_delay_ms: 2500,
        http_status: 599,
      }),
    })
    await expect(row).toContainText("重试序号 1")
    await expect(row).toContainText("重试上限 0")
    await expect(row).toContainText("重试间隔 2,500 毫秒")
    await expect(row).toContainText("HTTP 599")
  } finally {
    await context.close()
  }
})

test("known tools have friendly labels; unknown long tool names remain escaped and fully readable", async () => {
  const { page, context } = await setup()
  try {
    const row = page.getByRole("status")
    await update(page, {
      status: status({ phase: "tool_running", tool_name: "Read" }),
    })
    await expect(row).toHaveText("Running tool: Read files")
    await update(page, {
      status: status({ phase: "tool_running", tool_name: "Skill" }),
    })
    await expect(row).toHaveText("Running tool: Read skills")
    for (const [name, english, chinese] of [
      ["mcp__research_search__search", "Search the web", "搜索网页"],
      ["mcp__arxiv__get_abstract", "Read paper abstract", "读取论文摘要"],
    ]) {
      await update(page, {
        status: status({ phase: "tool_running", tool_name: name }),
      })
      await expect(row).toHaveText(`Running tool: ${english}`)
      await page.evaluate(() =>
        (
          window as unknown as { progressLanguage: (language: string) => void }
        ).progressLanguage("zh"),
      )
      await expect(row).toHaveText(`正在运行工具：${chinese}`)
      await page.evaluate(() =>
        (
          window as unknown as { progressLanguage: (language: string) => void }
        ).progressLanguage("en"),
      )
    }
    await update(page, {
      status: status({ phase: "tool_running", tool_name: "Skill" }),
    })
    await page.evaluate(() =>
      (
        window as unknown as { progressLanguage: (language: string) => void }
      ).progressLanguage("zh"),
    )
    await expect(row).toHaveText("正在运行工具：读取技能")
    const name =
      "<img src=x onerror=window.unexpectedProgressScript=true>" +
      "custom_tool_".repeat(80)
    await update(page, {
      status: status({
        phase: "tool_running",
        tool_name: name,
        retry_attempt: 1234567890123,
        max_retries: 9999999999999,
        retry_delay_ms: 9999999999999,
      }),
    })
    await expect(row).toContainText(name)
    await expect(row.locator("img")).toHaveCount(0)
    assert.equal(
      await page.evaluate(
        () =>
          (window as unknown as { unexpectedProgressScript?: boolean })
            .unexpectedProgressScript,
      ),
      undefined,
    )
    const dimensions = await row.evaluate((el) => ({
      width: el.clientWidth,
      scroll: el.scrollWidth,
    }))
    assert.ok(dimensions.scroll <= dimensions.width + 1)
  } finally {
    await context.close()
  }
})

test("null, unknown and cancelling status honor the supplied fallback without stale tool or retry metadata", async () => {
  const { page, context } = await setup()
  try {
    const row = page.getByRole("status")
    await expect(row).toHaveText("Working…")
    const retry = status({
      phase: "retrying",
      retry_attempt: 3,
      max_retries: 5,
      retry_delay_ms: 12000,
      tool_name: "Bash",
    })
    await update(page, {
      status: retry,
      cancelling: true,
      fallback: "Stopping response…",
    })
    await expect(row).toHaveText("Stopping response…")
    await expect(row).toHaveAttribute("data-runtime-phase", "fallback")
    await update(page, {
      status: null,
      cancelling: false,
      fallback: "Sending request…",
    })
    await expect(row).toHaveText("Sending request…")
    await update(page, {
      status: status({
        phase: "future_phase" as AgentRuntimeStatus["phase"],
        retry_attempt: 3,
      }),
      fallback: "Current activity unavailable",
    })
    await expect(row).toHaveText("Current activity unavailable")
    await expect(row).toHaveAttribute("data-runtime-phase", "fallback")
    await expect(page.getByRole("status")).toHaveCount(1)
    await expect(page.getByRole("alert")).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test("timestamp-only updates do not mutate the live text or create per-token announcements", async () => {
  const { page, context } = await setup()
  try {
    await update(page, { status: status({ phase: "waiting_model" }) })
    const row = page.getByRole("status")
    await expect(row).toHaveText("Waiting for the model…")
    await row.evaluate((el) => {
      const target = window as unknown as { progressMutations: number }
      target.progressMutations = 0
      new MutationObserver((records) => {
        target.progressMutations += records.length
      }).observe(el, { subtree: true, characterData: true, childList: true })
    })
    for (let index = 0; index < 4; index++)
      await update(page, {
        status: status({
          phase: "waiting_model",
          updated_at: `2026-12-08T03:00:0${index + 1}Z`,
        }),
      })
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    assert.equal(
      await page.evaluate(
        () =>
          (window as unknown as { progressMutations: number })
            .progressMutations,
      ),
      0,
    )
  } finally {
    await context.close()
  }
})

test("fractional retry delays remain exact and official retry indices may exceed the reported limit", async () => {
  const { page, context } = await setup()
  try {
    const row = page.getByRole("status")
    await update(page, {
      status: status({
        phase: "retrying",
        source: "sdk",
        retry_attempt: 7,
        max_retries: 2,
        retry_delay_ms: 1.5,
        http_status: 529,
      }),
    })
    await expect(row).toContainText("Retry attempt 7")
    await expect(row).toContainText("Retry limit 2")
    assert.doesNotMatch(await row.innerText(), /HTTP|ms|Retry delay/)
    await row.locator("summary").click()
    assert.match(await row.innerText(), /Retry delay 1.5 ms/)
    await expect(row).toContainText("Retry delay 1.5 ms")
    await expect(row).toContainText("HTTP 529")
    await expect(row).not.toContainText("%")
    await update(page, {
      status: status({
        phase: "retrying",
        retry_attempt: Number.MAX_SAFE_INTEGER + 1,
        max_retries: Number.MAX_SAFE_INTEGER + 1,
        retry_delay_ms: 0.0001234,
      }),
    })
    await expect(row).not.toContainText("Retry attempt")
    await expect(row).not.toContainText("Retry limit")
    await expect(row).toContainText("Retry delay 0.0001234 ms")
  } finally {
    await context.close()
  }
})
