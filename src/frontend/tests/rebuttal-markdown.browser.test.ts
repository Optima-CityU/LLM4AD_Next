import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect, type Page } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const api = "/api/v1/llm4ad/papers"
const fileApi = `${api}/source-versions/v2/file`
const assetsApi = `${api}/workspaces/w1/history/source%3Av2/download`
const regionApi = `${api}/workspaces/w1/regions`
const main = "paper/article.md"
const figure = "plots/score card.svg"
const supplemental = "project_context/extra/main.md"
const longFormula = `Inline $x_{${"m".repeat(80)}}$\n\n| Result | Accuracy |\n| --- | --- |\n| ${"S".repeat(90)} | 70% |`
const manuscript = [
  "# Evaluating the ablation",
  "The **relative gain** for $x_i$ is ~~uncertain~~ significant.",
  "$$\n\\frac{a}{b} + \\sum_i x_i\n$$",
  "|Variant|Accuracy|\n|:--|--:|\n|Full|**72.3%**|",
  "![Scores](../plots/score%20card.svg)",
  "[Data](../data.csv)",
  "![Missing](missing.png) ![Outside](../../private.png)",
  "![Remote](https://invalid.example/track.gif) ![Other](//invalid.example/track.gif)",
  '[Bad](javascript:alert%281%29) <img src="/unsafe" onerror="alert(1)">',
  "$\\includegraphics{https://invalid.example/evil.png}$",
].join("\n\n")

let cacheDir: string
let server: ViteDevServer
let browser: Browser
let origin: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "rebuttal-markdown-"))
  const app = await transformWithEsbuild(
    `
    import { useState } from "react"
    import { createRoot } from "react-dom/client"
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
    import { OpenAPI } from "@/client"
    import { PaperRegionProvider } from "@/components/Paper/PaperRegionWorkbench"
    import { RebuttalAddReport, useRebuttalEditor } from "@/components/Paper/RebuttalEditing"
    import { RebuttalReader } from "@/components/Paper/RebuttalMarkdown"
    import RebuttalSourceDialog from "@/components/Paper/RebuttalSourceDialog"
    import "@/components/Paper/RebuttalWorkbench.css"
    import "@/i18n"
    import "@/index.css"
    OpenAPI.BASE = location.origin
    OpenAPI.TOKEN = "fixture"
    const query = new QueryClient({defaultOptions:{queries:{retry:false}}})
    const workspace = {id:"w1", active_source_version_id:"v2"}
    const source = {
      workspace_id: workspace.id, id:"v2", content_hash:"revision", version:2,
      filename:"supplement.md",
      manifest:["supplement.md", "${main}", "data.csv", "${figure}", "paper.pdf", "paper/.llm4ad-directory"],
    }
    function Edit(){
      const region = { id:"response", revision:"original", content:"Existing text" }
      const editor = useRebuttalEditor({workspace,id:region.id,region,current:region.content})
      return <div className="rb-workbench">{editor.trigger}{editor.panel}</div>
    }
    function App(){
      const [closed,close] = useState(false)
      const mode = location.hash.slice(1)
      if (mode==="edit") return <PaperRegionProvider workspaceId={workspace.id}><Edit/></PaperRegionProvider>
      if (mode==="review") return <div className="rb-workbench"><RebuttalAddReport workspace={workspace}/></div>
      if (mode==="legacy") return <RebuttalSourceDialog source={{...source,filename:"bundle.zip",
        manifest:["${supplemental}","materials/paper.md","${main}","${figure}"]}}
        onClose={()=>close(true)} />
      if (mode==="long") return <RebuttalReader content={${JSON.stringify(longFormula)}}/>
      if (mode==="source" || mode==="supplement") return closed ? <p>Closed</p> :
        <RebuttalSourceDialog source={source} mainPath="source/${main}"
          initialPath={mode==="supplement"?"source/supplement.md":undefined} onClose={()=>close(true)}/>
      return <RebuttalReader plain={mode==="plain"} content={${JSON.stringify(manuscript)}}/>
    }
    createRoot(document.getElementById("root")).render(
      <QueryClientProvider client={query}><App/></QueryClientProvider>
    )
  `,
    "rebuttal-markdown-fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    root,
    cacheDir,
    configFile: false,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": `${root}/src`, "@docs": `${root}/../../docs` } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
        i18next react-i18next @tanstack/react-query radix-ui react-markdown remark-gfm remark-math
        rehype-katex rehype-highlight katex mermaid lucide-react axios sonner`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "rebuttal-markdown-fixture",
        resolveId: (id) => (id === "/fixture.tsx" ? "\0fixture" : undefined),
        load: (id) => (id === "\0fixture" ? app.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/__reader__", (_request, response) => {
            response.setHeader("content-type", "text/html")
            response.end(`<!doctype html><html lang="en"><head>
              <meta name="viewport" content="width=device-width,initial-scale=1">
              </head><body><main id="root" style="padding:12px"></main>
              <script type="module" src="/fixture.tsx"></script></body></html>`)
          })
        },
      },
    ],
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  })
  await server.listen()
  origin = new URL(server.resolvedUrls!.local[0]).origin
  browser = await chromium.launch({
    executablePath:
      process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
      "/usr/bin/google-chrome",
  })
})

after(async () => {
  await browser?.close()
  await server?.close()
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true })
})

/** Block external traffic and reject every unexpected request or mutation. */
async function open(
  t: TestContext,
  mode: string,
  width = 960,
  conflict = false,
) {
  const page = await browser.newPage({ viewport: { width, height: 840 } })
  const unexpected: string[] = []
  const reads: string[] = []
  const writes: unknown[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(unexpected, [])
  })
  page.on("pageerror", (error) => unexpected.push(error.message))
  await page.addInitScript((narrow) => {
    // Only the app owns the session. Chromium's embedded PDF viewer has an opaque origin.
    if (window !== window.top) return
    localStorage.setItem("access_token", "fixture")
    localStorage.setItem("llm4ad-language", narrow ? "zh" : "en")
    if (narrow)
      document.addEventListener("DOMContentLoaded", () =>
        document.documentElement.classList.add("dark"),
      )
  }, width <= 360)
  await page.route("**/*", (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const file = url.searchParams.get("path") ?? ""
    const deny = () => {
      unexpected.push(`${request.method()} ${url}`)
      return route.abort()
    }
    // Chromium's built-in PDF viewer loads its own local styles and scripts.
    if (url.protocol === "chrome:" || url.protocol === "chrome-extension:")
      return route.continue()
    if (url.origin !== origin) return deny()
    if (!path.startsWith("/api/"))
      return path === "/unsafe" ? deny() : route.continue()
    if (request.headers().authorization !== "Bearer fixture") return deny()
    if (request.method() === "GET") {
      if (path === fileApi) {
        const content = new Map([
          [main, manuscript],
          [supplemental, "Additional evidence"],
          ["materials/paper.md", "Related work"],
          ["supplement.md", "# Just the appendix"],
          ["data.csv", "a,b\n1,2"],
        ]).get(file)
        if (content === undefined) return deny()
        reads.push(file)
        return route.fulfill({
          json: { path: file, content, source_version_id: "v2" },
        })
      }
      if (path === assetsApi) {
        reads.push(file)
        if (file === `source/${figure}`)
          return route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="12"><rect width="60" height="12" fill="#087268"/></svg>',
          })
        if (file === "source/paper.pdf")
          return route.fulfill({
            contentType: "application/pdf",
            body: "%PDF-1.4\n%%EOF",
          })
      }
      if (path === regionApi)
        return route.fulfill({
          json: { regions: [], requests: [], batches: [] },
        })
    }
    if (
      (request.method() === "PATCH" && path === `${regionApi}/response`) ||
      (request.method() === "POST" &&
        path === `${api}/source-versions/v2/reviews`)
    ) {
      writes.push(request.postDataJSON())
      return route.fulfill({
        status: conflict ? 409 : 200,
        json: conflict ? { detail: "changed" } : { id: "saved" },
      })
    }
    return deny()
  })
  await page.goto(`${origin}/__reader__#${mode}`)
  await expect(page.locator("#root > *, [role=dialog]").first()).toBeVisible({
    timeout: 15000,
  })
  return { page, reads, writes }
}

const view = (page: Page, mode: string) =>
  page.locator(`[data-rebuttal-view="${mode}"]`)
const editor = (page: Page) => page.getByTestId("rebuttal-region-editor")
const preview = (page: Page) => page.getByTestId("rebuttal-live-preview")
const action = (page: Page, name: string) =>
  page.locator(`[data-rebuttal-action="${name}"]`)

async function screenshot(page: Page, name: string) {
  if (process.env.REBUTTAL_SCREENSHOTS === "1")
    await page.screenshot({
      path: join(tmpdir(), `ar-flow-md-${name}.png`),
      animations: "disabled",
    })
}

test("GFM, KaTeX and raw source preserve the manuscript without external media", async (t) => {
  const { page, reads, writes } = await open(t, "reader")
  const reader = page.getByTestId("rebuttal-markdown-reader")
  await expect(reader.getByRole("heading")).toHaveText(
    "Evaluating the ablation",
  )
  await expect(reader.locator("td strong")).toHaveText("72.3%")
  await expect(reader.locator("del")).toHaveText("uncertain")
  await expect(reader.locator(".katex-display .katex")).toBeVisible()
  await expect(reader.locator("p .katex").first()).toBeVisible()
  await expect(reader.locator("pre")).toHaveCount(0)
  await expect(reader.locator("img,script,a[href^='javascript:']")).toHaveCount(
    0,
  )
  await view(page, "raw").press("Enter")
  assert.equal(await reader.locator("pre").textContent(), manuscript)
  await view(page, "preview").click()
  await expect(reader.getByRole("table")).toBeVisible()
  assert.deepEqual([reads, writes], [[], []])
})

test("plain text stays literal and fits the narrow dark reader", async (t) => {
  const { page } = await open(t, "plain", 320)
  assert.equal(await page.locator("pre").textContent(), manuscript)
  await expect(page.locator(".katex,table,img")).toHaveCount(0)
  await view(page, "raw").click()
  assert.equal(await page.locator("pre").textContent(), manuscript)
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth),
    320,
  )
})

test("long inline math and tables scroll within a narrow inspector", async (t) => {
  const { page } = await open(t, "long", 320)
  await expect(page.locator(".katex")).toBeVisible()
  await expect(page.getByRole("table")).toBeVisible()
  await screenshot(page, "long")
  for (const block of [".katex", ".ar-md-table"]) {
    const scrolled = await page.locator(block).evaluate((node) => {
      node.scrollLeft = 12
      return node.scrollLeft
    })
    assert.equal(scrolled, 12)
  }
  const base = await page
    .locator(".katex-html .mathnormal")
    .first()
    .boundingBox()
  const subscript = await page
    .locator(".msupsub .mathnormal")
    .first()
    .boundingBox()
  assert.ok(base && subscript && subscript.y < base.y + base.height)
  const reader = page.getByTestId("rebuttal-markdown-reader")
  assert.equal(
    await reader.evaluate((node) => node.scrollWidth - node.clientWidth),
    0,
  )
  await view(page, "raw").click()
  assert.equal(
    await reader.evaluate((node) => node.scrollWidth - node.clientWidth),
    0,
  )
})

test("a legacy source bundle does not default to a supplement named main.md", async (t) => {
  const { page, reads } = await open(t, "legacy")
  await expect(page.getByRole("combobox")).toHaveValue(main)
  await expect(page.getByRole("img", { name: "Scores" })).toBeVisible()
  assert.deepEqual(reads, [main, `source/${figure}`])
})

test("submitted Markdown uses only owned relative figures and switches files without mixing contents", async (t) => {
  const { page, reads, writes } = await open(t, "source")
  const select = page.getByRole("combobox")
  await expect(select).toHaveValue(main)
  await expect(select.locator("option")).toHaveCount(5)
  await expect(select.locator("optgroup").first().locator("option")).toHaveText(
    main,
  )
  await expect(page.locator("img")).toHaveCount(1)
  await expect(page.getByRole("img", { name: "Scores" })).toHaveAttribute(
    "src",
    /^blob:/,
  )
  await expect(page.locator(".katex-display")).toBeVisible()
  assert.deepEqual(reads, [main, `source/${figure}`])
  await screenshot(page, "source")
  await view(page, "raw").click()
  assert.equal(await page.locator("pre").textContent(), manuscript)
  await page.getByRole("button", { name: "Next file" }).click()
  await expect(
    page.getByRole("heading", { name: "Just the appendix" }),
  ).toBeVisible()
  await expect(page.getByRole("dialog")).not.toContainText(
    "Evaluating the ablation",
  )
  await select.selectOption("data.csv")
  await expect(page.locator("pre")).toHaveText("a,b\n1,2")
  await expect(view(page, "raw")).toHaveCount(0)
  await select.selectOption(figure)
  await expect(page.locator("img")).toHaveAttribute("src", /^blob:/)
  await select.selectOption("paper.pdf")
  await expect(page.locator("iframe")).toHaveAttribute("src", /^blob:/)
  await expect(page.getByRole("button", { name: "Next file" })).toBeDisabled()
  assert.deepEqual(reads, [
    main,
    `source/${figure}`,
    "supplement.md",
    "data.csv",
    `source/${figure}`,
    "source/paper.pdf",
  ])
  await page.keyboard.press("Escape")
  await expect(page.getByText("Closed")).toBeVisible()
  assert.deepEqual(writes, [])
})

test("an explicit supplement takes priority without replacing the designated main manuscript", async (t) => {
  const { page, reads } = await open(t, "supplement", 320)
  await expect(page.getByRole("combobox")).toHaveValue("supplement.md")
  await expect(
    page.getByRole("heading", { name: "Just the appendix" }),
  ).toBeVisible()
  assert.deepEqual(reads, ["supplement.md"])
  await page.getByRole("combobox").selectOption(main)
  await expect(page.locator("img")).toHaveCount(1)
  assert.equal(
    await page
      .getByRole("dialog")
      .evaluate((n) => n.scrollWidth <= n.clientWidth),
    true,
  )
  await screenshot(page, "narrow")
})

const revision =
  "## Correction\n\nWe measured **accuracy** for $n=24$.\n\n> Repeated across seeds."

test("wide reply edits preview the original textarea live and save the exact guarded source", async (t) => {
  const { page, writes } = await open(t, "edit")
  await action(page, "edit-reply").click()
  const input = editor(page).locator("textarea")
  await expect(input).toHaveValue("Existing text")
  await input.fill(revision)
  await expect(preview(page).getByRole("heading")).toHaveText("Correction")
  await expect(preview(page).locator(".katex")).toBeVisible()
  const left = await input.boundingBox()
  const right = await preview(page).boundingBox()
  assert.ok(left && right && left.x + left.width < right.x)
  assert.deepEqual(writes, [])
  await screenshot(page, "split")
  await action(page, "save").click()
  await expect(editor(page)).toHaveCount(0)
  assert.deepEqual(writes, [{ base_revision: "original", content: revision }])
})

test("compact editing preserves the textarea, draft and 409 conflict across preview toggles", async (t) => {
  const { page, writes } = await open(t, "edit", 320, true)
  await action(page, "edit-reply").click()
  const input = editor(page).locator("textarea")
  await input.fill(revision)
  const original = await input.elementHandle()
  await view(page, "preview").click()
  await expect(input).toBeHidden()
  await expect(preview(page).getByRole("heading")).toHaveText("Correction")
  await expect(preview(page).locator(".katex")).toBeVisible()
  await view(page, "raw").click()
  assert.ok(await original?.evaluate((node) => node.isConnected))
  await expect(input).toHaveValue(revision)
  assert.deepEqual(writes, [])
  await page.reload()
  await expect(input).toHaveValue(revision)
  await action(page, "save").click()
  await expect(editor(page).getByRole("alert")).toContainText("Existing text")
  await expect(action(page, "save")).toBeDisabled()
  await view(page, "preview").click()
  await expect(preview(page).getByRole("heading")).toHaveText("Correction")
  await expect(editor(page).getByRole("alert")).toBeVisible()
  await view(page, "raw").click()
  await expect(input).toHaveValue(revision)
  await action(page, "cancel").click()
  await expect(editor(page)).toHaveCount(0)
  assert.deepEqual(writes, [{ base_revision: "original", content: revision }])
})

test("adding a report uses the existing fields and creation endpoint, with live preview", async (t) => {
  const { page, writes } = await open(t, "review")
  const add = page.getByTestId("rebuttal-add-review")
  await add.click()
  const dialog = page.getByRole("dialog")
  await dialog.getByLabel("Reviewer label").fill("Reviewer A")
  await dialog.getByLabel("Review title (optional)").fill("Validation")
  await dialog.getByLabel("Reviewer feedback").fill(revision)
  await expect(preview(page).getByRole("heading")).toHaveText("Correction")
  await expect(preview(page).locator(".katex")).toBeVisible()
  await screenshot(page, "report")
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()
  await add.click()
  await expect(dialog.getByLabel("Reviewer feedback")).toHaveValue(revision)
  assert.deepEqual(writes, [])
  await dialog.getByRole("button", { name: "Save review" }).click()
  await expect(dialog).toBeHidden()
  assert.deepEqual(writes, [
    {
      reviewer_label: "Reviewer A",
      title: "Validation",
      content: revision,
      source_system: "manual",
    },
  ])
})
