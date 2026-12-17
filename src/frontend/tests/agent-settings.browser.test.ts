import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let server: ViteDevServer
let browser: Browser
let origin: string
let cacheDir: string
let writes: { path: string; body: Record<string, unknown> }[] = []
let failSave = false
let holdSave: Promise<void> | null = null
let releaseSave: (() => void) | null = null

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-agent-settings-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';import{createRoot}from'react-dom/client';
    import{QueryClient,QueryClientProvider}from'@tanstack/react-query';
    import{OpenAPI}from'@/client';import i18n from'@/i18n';import'@/index.css';
    import{useEmbeddedModelBinding}from'@/hooks/useEmbeddedModelBinding';
    import{AgentModelControls}from'@/components/AgentBridge/AgentModelControls';
    OpenAPI.BASE=location.origin;OpenAPI.TOKEN='settings-test';
    i18n.changeLanguage(new URLSearchParams(location.search).get('lang')||'en');
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    function Settings(){
      const[state,setState]=useState({id:'workspace-a',binding:{provider_id:'p1',model_name:'Research model',context_window_tokens:4501,max_output_tokens:777},preferences:{reply_language:'auto',additional_guidance:''},disabled:false});
      window.settingsState=patch=>setState(old=>({...old,...patch}));
      const controls=useEmbeddedModelBinding(state.id,state.binding,state.preferences,{disabled:state.disabled});
      return <main style={{maxWidth:600,margin:'1rem auto',padding:16}}><h1>Settings test</h1><textarea aria-label="Unsent chat" defaultValue="Unsent prompt"/><AgentModelControls controls={controls} disabled={state.disabled} onConfigureModel={()=>{throw Error('Unexpected model handoff')}} onConfigurePreferences={()=>{throw Error('Unexpected preferences handoff')}}/></main>
    }
    createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><Settings/></QueryClientProvider>);
  `,
    "settings-fixture.tsx",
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
        "@tanstack/react-query",
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
        "@radix-ui/react-popover",
        "@radix-ui/react-portal",
        "axios",
        "clsx",
        "tailwind-merge",
        "sonner",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "settings-fixture",
        resolveId(id) {
          if (id === "virtual:settings") return "\0settings"
        },
        load(id) {
          if (id === "\0settings") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            const path = new URL(request.url ?? "/", "http://localhost")
              .pathname
            if (path === "/settings-test") {
              response.setHeader("Content-Type", "text/html")
              response.end(
                '<html><body><div id="root"></div><script type="module" src="/@id/__x00__settings"></script></body></html>',
              )
              return
            }
            if (!path.startsWith("/api/")) {
              next()
              return
            }
            response.setHeader("Content-Type", "application/json")
            if (path.includes("providers")) {
              response.end(
                JSON.stringify({
                  items: [
                    {
                      id: "p1",
                      name: "Research provider",
                      type: "anthropic",
                      model: "Research model;Other model",
                    },
                  ],
                  count: 1,
                }),
              )
              return
            }
            let body = ""
            for await (const chunk of request) body += chunk
            writes.push({ path, body: body ? JSON.parse(body) : {} })
            if (holdSave) await holdSave
            response.statusCode = failSave ? 503 : 200
            response.end(
              JSON.stringify(failSave ? { detail: "temporary error" } : {}),
            )
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0 },
  })
  await server.listen()
  origin = server.resolvedUrls!.local[0].replace(/\/$/, "")
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
    headless: true,
  })
})
after(async () => {
  releaseSave?.()
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})
async function open(page: Page, language = "en") {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  writes = []
  failSave = false
  holdSave = null
  releaseSave = null
  await page.goto(`${origin}/settings-test?lang=${language}`)
  await expect(
    page.getByRole("combobox", {
      name: language === "en" ? "Model" : "模型",
      exact: true,
    }),
  )
    .toBeEnabled()
    .catch(async (error) => {
      throw new Error(
        `${error}\nBrowser errors: ${JSON.stringify(errors)}\n${await page.locator("body").innerText()}`,
      )
    })
}
async function state(page: Page, patch: Record<string, unknown>) {
  await page.evaluate(
    (value) =>
      (
        window as unknown as { settingsState: (value: unknown) => void }
      ).settingsState(value),
    patch,
  )
}

test("configured settings consolidate four fields, preserve custom ranges and keep unsent chat", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 740 } })
  try {
    await open(page)
    const settings = page.getByRole("button", {
      name: "Conversation settings",
      exact: true,
    })
    await expect(settings).toHaveCount(1)
    await expect(
      page.getByRole("button", { name: "More settings", exact: true }),
    ).toHaveCount(0)
    await settings.focus()
    await page.keyboard.press("Enter")
    const context = page.getByLabel("Context window (tokens)", { exact: true })
    await expect(context).toHaveValue("4501")
    await expect(
      page.getByLabel("Maximum output (tokens)", { exact: true }),
    ).toHaveValue("777")
    await context.fill("4096")
    await page
      .getByLabel("Maximum output (tokens)", { exact: true })
      .fill("256000")
    await page
      .getByLabel("Additional guidance", { exact: true })
      .fill("Preserve my evidence")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(context).toHaveCount(0)
    assert.equal(writes.length, 2)
    assert.equal(writes[0].body.context_window_tokens, 4096)
    assert.equal(writes[0].body.max_output_tokens, 256000)
    assert.deepEqual(writes[1].body.conversation_preferences, {
      reply_language: "auto",
      additional_guidance: "Preserve my evidence",
    })
    await expect(page.getByLabel("Unsent chat")).toHaveValue("Unsent prompt")
    await expect(settings).toBeFocused()
  } finally {
    await page.close()
  }
})

test("popover errors retain edits; duplicate submit and cross-workspace completion are isolated", async () => {
  const page = await browser.newPage()
  try {
    await open(page)
    await page
      .getByRole("button", { name: "Conversation settings", exact: true })
      .click()
    const guidance = page.getByLabel("Additional guidance", { exact: true })
    await guidance.fill("retain this on error")
    failSave = true
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "Could not save conversation preferences" }),
    ).toBeVisible()
    await expect(guidance).toHaveValue("retain this on error")
    failSave = false
    holdSave = new Promise((resolve) => {
      releaseSave = resolve
    })
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(
      page.getByRole("button", { name: "Loading...", exact: true }),
    ).toBeDisabled()
    await state(page, { id: "workspace-b" })
    const settings = page.getByRole("button", {
      name: "Conversation settings",
      exact: true,
    })
    await expect(settings).toBeEnabled()
    await settings.click()
    await guidance.fill("workspace B draft")
    releaseSave!()
    await expect(guidance).toHaveValue("workspace B draft")
    assert.equal(writes.length, 2)
    assert.ok(writes.every((write) => write.path.includes("workspace-a")))
  } finally {
    releaseSave?.()
    await page.close()
  }
})

test("dirty remote changes and running transitions keep settings drafts visible and locked", async () => {
  const page = await browser.newPage()
  try {
    await open(page)
    await page
      .getByRole("button", { name: "Conversation settings", exact: true })
      .click()
    const guidance = page.getByLabel("Additional guidance", { exact: true })
    await guidance.fill("local draft")
    await state(page, {
      preferences: {
        reply_language: "en",
        additional_guidance: "remote draft",
      },
    })
    await expect(
      page.getByText("Settings changed in another window.", { exact: false }),
    ).toBeVisible()
    await expect(guidance).toHaveValue("local draft")
    await expect(
      page.getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled()
    await page
      .getByRole("button", { name: "Load latest settings", exact: true })
      .click()
    await expect(guidance).toHaveValue("remote draft")
    await guidance.fill("another local draft")
    await state(page, { disabled: true })
    await expect(guidance).toBeDisabled()
    await expect(
      page.getByRole("button", { name: "Conversation settings", exact: true }),
    ).toBeDisabled()
    await state(page, { disabled: false })
    await expect(guidance).toBeEnabled()
    await expect(guidance).toHaveValue("another local draft")
    assert.equal(writes.length, 0)
  } finally {
    await page.close()
  }
})
