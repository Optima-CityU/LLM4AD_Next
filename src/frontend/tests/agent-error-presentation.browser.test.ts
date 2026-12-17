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
import { sanitizeAgentErrorText } from "../src/components/AgentBridge/agentPresentation.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const workspaceId = "error-presentation-workspace"
const sessionId = `${workspaceId.replace(/-/g, "")}-formatting`
const originalTime = "2024-03-06T04:05:06Z"
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
let rows: Record<string, unknown>[] = []
let active: { turn_id: string; state: string } | null = null
let cursor = 0
let failHistory = false
let failStream = false
let rejectSend = false
let historyReads = 0
let streamReads = 0
let sends = 0
let preparationReads = 0
let rejectPreparation = false
let snapshotFallback = false
const streams = new Set<ServerResponse>()
const diagnostic = [
  "Provider request ended: ECONNRESET",
  "Authorization: Bearer hidden-header-token",
  "x-api-key: hidden-api-key",
  '{"api_key":"hidden-json-key","request_id":"request-safe"}',
  JSON.stringify({
    client_secret: 'hidden-escaped-prefix"hidden-escaped-suffix',
    request_id: "request-safe",
  }),
  "https://provider.example/api?access_token=hidden-url-token&request_id=request-safe",
  "https://hidden-user:hidden-password@provider.example/api",
  "sk-hiddencredential123456789",
  "<img src=x onerror=window.unexpectedErrorScript=true>",
  "Useful diagnostic evidence ".repeat(1600),
  "END-OF-FULL-DIAGNOSTIC",
].join("\n")
const detail = (patch: Record<string, unknown> = {}) => ({
  code: "connection_reset",
  source: "provider",
  occurred_at: originalTime,
  technical_detail: diagnostic,
  http_status: 502,
  request_id: "request-safe",
  sdk_error: "connection_reset",
  retryable: true,
  historical: true,
  ...patch,
})
const errorRow = (patch: Record<string, unknown> = {}) => ({
  id: "old-error",
  ordinal: 1,
  role: "assistant",
  kind: "error",
  content: diagnostic,
  turn_id: "old-turn",
  timestamp: originalTime,
  error_detail: detail(),
  ...patch,
})
function emit(event: Record<string, unknown>) {
  const frame = {
    session_id: sessionId,
    timestamp: "2026-12-08T01:00:00Z",
    turn_id: "live-turn",
    ...event,
    seq: ++cursor,
  }
  for (const stream of streams)
    stream.write(
      `id: ${cursor}\nevent: agent\ndata: ${JSON.stringify(frame)}\n\n`,
    )
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-agent-error-ui-"))
  const app = await transformWithEsbuild(
    `
    import React from'react';import{createRoot}from'react-dom/client';
    import{QueryClient,QueryClientProvider}from'@tanstack/react-query';
    import Runtime from'@/components/Paper/PaperNativeRuntime';import{OpenAPI}from'@/client';
    import i18n from'@/i18n';import'@/index.css';
    OpenAPI.BASE=location.origin;OpenAPI.TOKEN='error-fixture-token';
    i18n.changeLanguage(new URLSearchParams(location.search).get('lang')||'en');
    window.changeErrorLanguage=language=>i18n.changeLanguage(language);
    window.errorCopies=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>window.errorCopies.push(text)}});
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><main style={{height:'100dvh',display:'flex',maxWidth:900,margin:'0 auto'}}><Runtime workspaceId="${workspaceId}" stage="formatting" modelReady prerequisiteReady profileKey="stable-profile" artifactPaths={[]} modelName="Fixture model" modelProviderId="fixture-provider" contextWindowTokens={128000} maxOutputTokens={16384} conversationPreferences={{}} conversationFirst guidance={{title:'History is ready',description:'Read the existing conversation.',examples:[]}} onConfigureModel={()=>{throw Error('Unexpected model editor')}} onConfigurePreferences={()=>{throw Error('Unexpected settings editor')}} onOpenArtifact={()=>{}}/></main></QueryClientProvider>);
  `,
    "agent-error-fixture.tsx",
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
        "react-dom",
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
    plugins: [
      tailwindcss(),
      {
        name: "agent-error-fixture",
        resolveId(id) {
          if (id === "virtual:agent-error") return "\0agent-error"
        },
        load(id) {
          if (id === "\0agent-error") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            const path = new URL(request.url ?? "/", "http://localhost")
              .pathname
            if (path === "/error-test") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__agent-error"></script></body></html>',
              )
              return
            }
            if (!path.startsWith("/api/")) {
              next()
              return
            }
            const json = (value: unknown) => {
              response.setHeader("Content-Type", "application/json")
              response.end(JSON.stringify(value))
            }
            if (path.endsWith("/agent/events")) {
              streamReads++
              if (failStream) {
                response.statusCode = 503
                json({ detail: "SSE read failed: diagnostic ECONNRESET" })
                return
              }
              response.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
              })
              if (snapshotFallback && failHistory) {
                await new Promise((r) => setTimeout(r, 180))
                const snapshot = {
                  session_id: sessionId,
                  history_revision: 0,
                  cursor,
                  messages: rows,
                  active_turn: active,
                  interactions: [],
                  has_more: false,
                  before: null,
                }
                response.write(
                  `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
                )
              } else response.write("event: connected\ndata: {}\n\n")
              streams.add(response)
              request.on("close", () => streams.delete(response))
              return
            }
            if (path.endsWith("/agent/messages")) {
              historyReads++
              if (failHistory) {
                response.statusCode = 503
                json({
                  detail:
                    "History request failed Authorization: Bearer hidden-history-token",
                })
                return
              }
              json({
                session_id: sessionId,
                messages: rows,
                active_turn: active,
                interactions: [],
                cursor,
                history_revision: 0,
                has_more: false,
                before: null,
              })
              return
            }
            if (path.endsWith("/agent/session")) {
              preparationReads++
              if (rejectPreparation) {
                response.statusCode = 503
                json({ detail: "Temporary preparation failure" })
                return
              }
              json({ session_id: sessionId })
              return
            }
            if (path.endsWith("/agent/turns")) {
              sends++
              response.statusCode = rejectSend ? 400 : 200
              json(
                rejectSend
                  ? {
                      detail:
                        "Operation failed: quoted API Error authentication_failed Authorization: Bearer hidden-command-token",
                    }
                  : {
                      turn_id: "unused-turn",
                      state: "accepted",
                      created: true,
                    },
              )
              return
            }
            if (path.includes("providers")) {
              json({
                items: [
                  {
                    id: "fixture-provider",
                    name: "Fixture provider",
                    type: "anthropic",
                    model: "Fixture model",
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
  for (const stream of streams) stream.end()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

async function setup(
  options: {
    rows?: Record<string, unknown>[]
    lang?: string
    historyFailure?: boolean
    streamFailure?: boolean
    live?: boolean
  } = {},
) {
  for (const stream of streams) stream.end()
  streams.clear()
  rows = options.rows ?? [errorRow()]
  active = options.live ? { turn_id: "live-turn", state: "running" } : null
  cursor = 0
  sends = 0
  historyReads = 0
  streamReads = 0
  failHistory = options.historyFailure ?? false
  failStream = options.streamFailure ?? false
  rejectSend = false
  const context = await browser.newContext({
    viewport: { width: 1000, height: 850 },
    timezoneId: "Asia/Shanghai",
  })
  const page = await context.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript(() => {
    Reflect.set(window, "alertCount", 0)
    new MutationObserver(() => {
      if (document.querySelector('[role="alert"]'))
        Reflect.set(
          window,
          "alertCount",
          Number(Reflect.get(window, "alertCount")) + 1,
        )
    }).observe(document, { childList: true, subtree: true })
  })
  await page.goto(`${origin}/error-test?lang=${options.lang ?? "en"}`)
  await expect(page.getByTestId("agent-bridge"))
    .toBeVisible()
    .catch(async (error) => {
      throw Error(`${error}\n${JSON.stringify(errors)}`)
    })
  await expect.poll(() => historyReads).toBeGreaterThan(0)
  const input = page.getByRole("textbox", {
    name: options.lang === "zh" ? "消息" : "Message",
    exact: true,
  })
  return { page, context, input }
}

function notices(page: Page) {
  return page.locator("[data-agent-error-notice]")
}

test("diagnostic redaction is idempotent and retains nonsecret request evidence", () => {
  const sanitized = sanitizeAgentErrorText(diagnostic)
  assert.equal(sanitizeAgentErrorText(sanitized), sanitized)
  assert.ok(sanitized.includes("request-safe"))
  assert.ok(sanitized.includes("END-OF-FULL-DIAGNOSTIC"))
  assert.ok(!sanitized.includes("hidden-escaped-suffix"))
})
async function openDetails(page: Page, notice = notices(page).first()) {
  const summary = notice.locator("summary")
  await summary.focus()
  await page.keyboard.press("Enter")
  await expect(notice.locator("details")).toHaveAttribute("open", "")
  return notice.locator("pre")
}

test("historical provider failures are compact, localized, timestamped and passively disclosed with safe full copying", async () => {
  const { page, context, input } = await setup()
  try {
    const notice = notices(page)
    await expect(page.locator('[data-message-id="old-error"]')).toBeVisible()
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText("Connection interrupted")
    await expect(notice).toContainText("Historical error")
    await expect(notice).toContainText("Model provider")
    await expect(notice.locator("time")).toHaveAttribute(
      "datetime",
      originalTime,
    )
    await expect(notice.locator("pre")).not.toBeVisible()
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    await input.fill("Keep this unsent diagnostic question")
    const pre = await openDetails(page)
    await expect(pre).toContainText("END-OF-FULL-DIAGNOSTIC")
    assert.ok((await pre.innerText()).length > 30000)
    const geometry = await pre.locator("..").evaluate((el) => ({
      height: el.clientHeight,
      scroll: el.scrollHeight,
      width: el.clientWidth,
      scrollWidth: el.scrollWidth,
    }))
    assert.ok(geometry.height <= 260 && geometry.scroll > geometry.height)
    assert.ok(geometry.scrollWidth <= geometry.width + 1)
    const copy = notice.getByRole("button", {
      name: "Copy diagnostics",
      exact: true,
    })
    await copy.focus()
    await page.keyboard.press("Enter")
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { errorCopies: string[] }).errorCopies.length,
        ),
      )
      .toBe(1)
    const copied = await page.evaluate(
      () => (window as unknown as { errorCopies: string[] }).errorCopies[0],
    )
    for (const secret of [
      "hidden-header-token",
      "hidden-api-key",
      "hidden-json-key",
      "hidden-escaped-prefix",
      "hidden-escaped-suffix",
      "hidden-url-token",
      "hidden-user",
      "hidden-password",
      "sk-hiddencredential123456789",
    ])
      assert.ok(!copied.includes(secret), `Secret retained: ${secret}`)
    assert.ok(
      copied.includes("request-safe") &&
        copied.includes("END-OF-FULL-DIAGNOSTIC"),
    )
    assert.equal(
      await page.evaluate(
        () =>
          (window as unknown as { unexpectedErrorScript?: boolean })
            .unexpectedErrorScript,
      ),
      undefined,
    )
    await expect(input).toHaveValue("Keep this unsent diagnostic question")
    assert.equal(sends, 0)
    await page.reload()
    await expect(notices(page)).toHaveCount(1)
    await expect(page.locator('.agent-footer [role="alert"]')).toHaveCount(0)
    assert.equal(sends, 0)
  } finally {
    await context.close()
  }
})

test("Chinese errors retain their original time and unknown codes never invent a provider cause", async () => {
  const { page, context } = await setup({
    lang: "zh",
    rows: [
      errorRow({
        error_detail: detail({
          code: "future_native_error",
          technical_detail: "Unknown native diagnostic evidence",
        }),
      }),
    ],
  })
  try {
    const notice = notices(page)
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText("请求未完成")
    await expect(notice).toContainText("历史错误")
    await expect(notice.locator("time")).toHaveAttribute(
      "datetime",
      originalTime,
    )
    const zhTime = await page.evaluate(
      (value) =>
        new Intl.DateTimeFormat("zh", {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(value)),
      originalTime,
    )
    await expect(notice.locator("time")).toHaveText(zhTime)
    await page.evaluate(() =>
      (
        window as unknown as { changeErrorLanguage: (value: string) => void }
      ).changeErrorLanguage("en"),
    )
    await expect(notice).toContainText("Request did not complete")
    const enTime = await page.evaluate(
      (value) =>
        new Intl.DateTimeFormat("en", {
          dateStyle: "medium",
          timeStyle: "short",
        }).format(new Date(value)),
      originalTime,
    )
    await expect(notice.locator("time")).toHaveText(enTime)
    await openDetails(page)
    await expect(notice.locator("pre")).toContainText("future_native_error")
    assert.equal(sends, 0)
  } finally {
    await context.close()
  }
})

test("legacy marked errors get generic safe details while ordinary error quotations and tool failures keep their rows", async () => {
  const quoted =
    "A quoted example: API Error connection_reset does not mean this response failed."
  const { page, context } = await setup({
    rows: [
      errorRow({
        error_detail: null,
        content: "Legacy ECONNRESET Authorization: Bearer hidden-legacy-token",
      }),
      {
        id: "quoted",
        ordinal: 2,
        role: "assistant",
        kind: "text",
        content: quoted,
      },
      {
        id: "tool",
        ordinal: 3,
        role: "tool",
        kind: "tool_result",
        tool_name: "Read",
        content: "Tool-only API Error example",
        status: "failed",
      },
    ],
  })
  try {
    await expect(notices(page)).toHaveCount(1)
    await expect(notices(page)).toContainText("Request did not complete")
    await expect(notices(page)).not.toContainText("Connection interrupted")
    await expect(page.getByText(quoted, { exact: true })).toBeVisible()
    await expect(page.locator(".agent-activity")).toHaveCount(1)
    await openDetails(page)
    await expect(notices(page).locator("pre")).not.toContainText(
      "hidden-legacy-token",
    )
    assert.equal(sends, 0)
  } finally {
    await context.close()
  }
})

test("live canonical failure and terminal settlement render once without raising a second footer alert", async () => {
  const { page, context, input } = await setup({ rows: [], live: true })
  try {
    await expect.poll(() => streams.size).toBeGreaterThan(0)
    await input.fill("new unsent text")
    emit({
      type: "message",
      message: {
        id: "partial",
        ordinal: 1,
        role: "assistant",
        kind: "text",
        turn_id: "live-turn",
        content: "Useful partial response",
      },
    })
    const live = errorRow({
      id: "live-turn:error",
      ordinal: 2,
      turn_id: "live-turn",
      error_detail: detail({ historical: false }),
    })
    rows = [live]
    emit({ type: "message", message: live })
    active = null
    emit({
      type: "turn_finished",
      state: "failed",
      withdrawn: false,
      error: diagnostic,
      error_detail: detail({ historical: false }),
      error_message_ids: [],
    })
    await expect(notices(page)).toHaveCount(1)
    await expect(
      page.getByText("Useful partial response", { exact: true }),
    ).toBeVisible()
    await expect(notices(page)).not.toContainText("Historical error")
    await expect(page.locator('.agent-footer [role="alert"]')).toHaveCount(0)
    await expect(input).toHaveValue("new unsent text")
    assert.equal(sends, 0)
  } finally {
    await context.close()
  }
})

test("history retry shares safe operation presentation and only retries the read", async () => {
  const { page, context, input } = await setup({
    rows: [],
    historyFailure: true,
  })
  try {
    const notice = page.locator(
      ".agent-history-error [data-agent-error-notice]",
    )
    await expect(notice).toBeVisible()
    await expect(notice).toContainText("Conversation history unavailable")
    await input.fill("Unsent history retry draft")
    await openDetails(page, notice)
    await expect(notice.locator("pre")).not.toContainText(
      "hidden-history-token",
    )
    const before = historyReads
    failHistory = false
    await notice.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(notice).toHaveCount(0)
    assert.ok(historyReads > before)
    assert.equal(sends, 0)
    await expect(input).toHaveValue("Unsent history retry draft")
  } finally {
    await context.close()
  }
})

test("SSE retry stays a transport operation and preserves the draft without sending", async () => {
  const { page, context, input } = await setup({
    rows: [],
    streamFailure: true,
  })
  try {
    const notice = page.locator(".agent-footer [data-agent-error-notice]")
    await expect(notice).toBeVisible()
    await expect(notice).toContainText("Conversation connection unavailable")
    await expect(notice).not.toContainText("Model provider")
    await input.fill("Unsent reconnect draft")
    const before = streamReads
    failStream = false
    await notice.getByRole("button", { name: "Retry", exact: true }).click()
    await expect(notice).toHaveCount(0)
    assert.ok(streamReads > before)
    assert.equal(sends, 0)
    await expect(input).toHaveValue("Unsent reconnect draft")
  } finally {
    await context.close()
  }
})

test("confirmed permission denial is distinct from authentication failure in English and Chinese", async () => {
  const { page, context } = await setup({
    rows: [
      errorRow({
        error_detail: detail({
          code: "permission_denied",
          http_status: 403,
          sdk_error: "permission_denied",
          technical_detail: "Confirmed service access denied",
        }),
      }),
    ],
  })
  try {
    const notice = notices(page)
    await expect(notice).toContainText("Access denied")
    await expect(notice).not.toContainText("Authentication failed")
    await expect(notice).toContainText("permissions")
    await page.evaluate(() =>
      (
        window as unknown as { changeErrorLanguage: (value: string) => void }
      ).changeErrorLanguage("zh"),
    )
    await expect(notice).toContainText("访问被拒绝")
    await expect(notice).not.toContainText("身份验证失败")
    await openDetails(page)
    await expect(notice.locator("pre")).toContainText("http_status: 403")
    assert.equal(sends, 0)
  } finally {
    await context.close()
  }
})

test("command failures remain generic operations, sanitize raw details and retain the unsent draft", async () => {
  const { page, context, input } = await setup({ rows: [] })
  try {
    rejectSend = true
    await input.fill("Retain this rejected prompt")
    await page
      .getByRole("button", { name: "Send message", exact: true })
      .click()
    const notice = page.locator(".agent-footer [data-agent-error-notice]")
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText("Request did not complete")
    await expect(notice).not.toContainText("Model provider")
    await expect(notice).not.toContainText("Authentication failed")
    await openDetails(page, notice)
    await expect(notice.locator("pre")).toContainText(
      "quoted API Error authentication_failed",
    )
    await expect(notice.locator("pre")).not.toContainText(
      "hidden-command-token",
    )
    await expect(input).toHaveValue("Retain this rejected prompt")
    await expect(
      page.getByRole("button", { name: "Conversation settings", exact: true }),
    ).toHaveCount(1)
    assert.equal(sends, 1)
    await notice.getByRole("button", { name: "Close", exact: true }).click()
    await expect(notice).toHaveCount(0)
    assert.equal(sends, 1)
  } finally {
    await context.close()
  }
})

test("short stream loss and snapshot fallback avoid flashing alerts or sending", async () => {
  snapshotFallback = true
  const { page, context, input } = await setup({
    historyFailure: true,
    rows: [
      {
        id: "saved",
        role: "assistant",
        kind: "text",
        content: "Saved message",
        ordinal: 1,
      },
    ],
  })
  try {
    await expect(page.getByText("Saved message")).toBeVisible()
    await input.fill("Keep this draft")
    await expect(notices(page)).toHaveCount(0)
    failHistory = false
    for (const stream of streams) stream.end()
    await expect.poll(() => streamReads).toBe(2)
    await expect(page.getByText("Reconnecting…", { exact: false })).toHaveCount(
      0,
    )
    // The second automatic wait is longer than the ordinary failure grace interval.
    for (const stream of streams) stream.end()
    await expect.poll(() => streamReads).toBe(3)
    await expect(page.getByText("Reconnecting…", { exact: false })).toHaveCount(
      0,
    )
    assert.equal(
      await page.evaluate(() => Reflect.get(window, "alertCount")),
      0,
    )
    for (const stream of streams) stream.end()
    await page
      .locator(".agent-composer-hint")
      .getByRole("button", { name: "Retry", exact: true })
      .click({ timeout: 2000 })
    await expect.poll(() => streamReads, { timeout: 2000 }).toBe(4)
    await expect(page.getByText("Reconnecting…", { exact: false })).toHaveCount(
      0,
    )
    expect(await page.evaluate(() => Reflect.get(window, "alertCount"))).toBe(0)
    await expect(input).toHaveValue("Keep this draft")
    assert.equal(sends, 0)
  } finally {
    snapshotFallback = false
    await context.close()
  }
})

test("a persisted outage offers one matching read action at a time", async () => {
  rejectPreparation = true
  const { page, context } = await setup({
    historyFailure: true,
    streamFailure: true,
    rows: [],
  })
  try {
    await expect(
      page.getByRole("alert", { name: "Conversation history unavailable" }),
    ).toBeVisible()
    await expect.poll(() => streamReads).toBeGreaterThanOrEqual(2)
    await expect(page.getByRole("alert")).toHaveCount(1)
    failHistory = false
    await page
      .locator(".agent-history-error")
      .getByRole("button", { name: "Retry", exact: true })
      .click()
    await expect(
      page.getByRole("alert", { name: "Conversation connection unavailable" }),
    ).toBeVisible()
    const prep = preparationReads
    failStream = false
    await page
      .locator(".agent-error")
      .getByRole("button", { name: "Retry", exact: true })
      .click()
    await expect.poll(() => streams.size).toBeGreaterThan(0)
    assert.equal(preparationReads, prep)
    await expect(
      page.locator('.agent-error [data-error-source="platform"]'),
    ).toBeVisible()
    rejectPreparation = false
    await page
      .locator(".agent-error")
      .getByRole("button", { name: "Retry", exact: true })
      .click()
    await expect(notices(page)).toHaveCount(0)
    assert.equal(preparationReads, prep + 1)
    assert.equal(sends, 0)
  } finally {
    rejectPreparation = false
    await context.close()
  }
})

test("old native timeouts are compact, distinguishable and inspectable", async () => {
  const { page, context } = await setup({
    lang: "zh",
    rows: [
      errorRow({
        error_detail: detail({
          historical: false,
          code: "timeout",
          http_status: 504,
        }),
      }),
    ],
  })
  try {
    const n = notices(page)
    await expect(n).toHaveAttribute("data-historical", "true")
    await expect(n).toContainText("响应超时")
    assert.ok((await n.boundingBox())!.height <= 65)
    const article = n.locator("..")
    await expect(article).toHaveCSS("border-top-width", "0px")
    assert.ok((await article.boundingBox())!.height <= 45)
    assert.doesNotMatch(await n.innerText(), /模型服务|504|request-safe/)
    await openDetails(page)
    await expect(n.locator("pre")).toContainText("http_status: 504")
    await expect(n.locator("pre")).not.toContainText("hidden-header-token")
  } finally {
    await context.close()
  }
})
