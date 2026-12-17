import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, type TestContext, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
const article =
  "# Experiments\r\n" +
  "Study 🎯 results.\r\n".repeat(70) +
  "The **baseline** gained accuracy.\r\n![remote](https://example.invalid/x)\r\n" +
  "Other data\n".repeat(50)
const report = "Please clarify 🎯\r\nwhat changed."
const typst =
  "Intro\n".repeat(75) +
  "= Additional results\n" +
  "An observation.\n".repeat(100)
const tex = "\\section{Setup}\nWe used 30 trials."
const base = {
  id: "article",
  target_id: "entry:a",
  source: "paper",
  path: "paper.md",
  version: "v2",
  review_id: "",
  label: "R1.1",
  title: "Paper",
  section: "",
  before: "",
  after: "",
  claim: "Our baseline improved.",
  quote: "baseline** gained",
  rects: [],
  start: article.indexOf("baseline"),
  end: article.indexOf(" accuracy"),
  page: null,
  status: "located",
}
const citations = [
  base,
  {
    ...base,
    id: "overlap",
    target_id: "entry:b",
    label: "R1.2",
    quote: "gained accuracy",
    start: article.indexOf("gained"),
    end: article.indexOf("accuracy") + 8,
  },
  {
    ...base,
    id: "review",
    source: "review",
    target_id: "concern:c",
    path: "",
    title: "Reviewer B",
    review_id: "rev",
    version: "hash",
    label: "R2.1",
    reviewText: report,
    quote: "🎯\r\nwhat",
    start: report.indexOf("🎯"),
    end: report.indexOf(" changed"),
  },
  {
    ...base,
    id: "supp",
    source: "supplement",
    path: "data.tex",
    quote: "30 trials",
    start: tex.indexOf("30"),
    end: tex.length - 1,
  },
  {
    ...base,
    id: "legacy",
    path: "extra.typ",
    quote: "",
    start: null,
    end: null,
    section: "additional-results",
    status: "missing",
  },
  {
    ...base,
    id: "stale",
    path: "data.tex",
    version: "old",
    quote: "30 trials",
    start: tex.indexOf("30"),
    end: tex.length - 1,
  },
  { ...base, id: "foreign", path: "https://invalid.example/test.pdf" },
  { ...base, id: "mismatch", path: "extra.typ", quote: "No exact text" },
  {
    ...base,
    id: "ambiguous",
    path: "extra.typ",
    quote: "Intro",
    start: 0,
    end: 5,
    status: "ambiguous",
  },
  {
    ...base,
    id: "pdf",
    path: "paper.pdf",
    page: 2,
    rects: [
      { page: 2, x: 0.15, y: 0.35, width: 0.2, height: 0.1 },
      { page: 3, x: 0.1, y: 0.12, width: 0.7, height: 0.06 },
    ],
  },
  {
    ...base,
    id: "old-pdf",
    path: "paper.pdf",
    version: "v1",
    page: 3,
    rects: [{ page: 3, x: 0.15, y: 0.35, width: 0.2, height: 0.1 }],
  },
  { ...base, id: "bad-pdf", path: "bad.pdf" },
]

/** Build three actual pages with distinct opaque shapes and a PDF cross-reference table. */
function documentBytes() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 3 /Kids [3 0 R 4 0 R 5 0 R] >>",
  ]
  for (let i = 0; i < 3; i++)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 560] /Resources << >> /Contents ${i + 6} 0 R >>`,
    )
  for (let i = 0; i < 3; i++) {
    const op = `0 .3 .6 rg 60 315 ${60 + 10 * i} 48 re f\n`
    objects.push(`<< /Length ${op.length} >>\nstream\n${op}endstream`)
  }
  let text = "%PDF-1.4\n"
  let table = "xref\n0 9\n0000000000 65535 f \n"
  objects.forEach((obj, i) => {
    table += `${String(text.length).padStart(10, "0")} 00000 n \n`
    text += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  return Buffer.from(
    text +
      table +
      `trailer\n<< /Root 1 0 R /Size 9 >>\nstartxref\n${text.length}\n%%EOF\n`,
  )
}

let browser: Browser
let server: ViteDevServer
let cacheDir: string
let origin: string
before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-reader-"))
  const fixture = await transformWithEsbuild(
    `
    import {useState,StrictMode} from "react"
    import {createRoot} from "react-dom/client"
    import "@/i18n"
    import "@/index.css"
    import Reader from "@/components/Paper/RebuttalCitationReader"
    const source={workspace_id:'w',id:'v2',content_hash:'hash',manifest:['extra.typ','paper.md','paper.pdf','data.tex','bad.pdf']}
    function App(){
      const [open,setOpen]=useState(false)
      const [jump,setJump]=useState("")
      const id=location.hash.slice(1)
      return <><button id="opener" onClick={()=>setOpen(true)}>Open</button><output>{jump}</output>
        {open && <Reader source={source} initialId={id||undefined} initialPath="source/paper.md"
          citations={id ? ${JSON.stringify(citations)} : []}
          onNavigate={value=>{setJump(value);setOpen(false)}} onClose={()=>setOpen(false)} />}</>
    }
    createRoot(document.getElementById('app')).render(<StrictMode><App/></StrictMode>)
  `,
    "fixture.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    root,
    cacheDir,
    configFile: false,
    envFile: false,
    define: { "import.meta.env.VITE_API_URL": '""' },
    resolve: { alias: { "@": `${root}/src` } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        "react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime i18next react-i18next radix-ui lucide-react katex react-markdown remark-gfm remark-math axios".split(
          " ",
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "reader-test",
        resolveId: (id) => (id === "/fixture.tsx" ? "\0fixture" : undefined),
        load: (id) => (id === "\0fixture" ? fixture.code : undefined),
        configureServer(vite) {
          vite.middlewares.use("/example", (_request, response) => {
            response.setHeader("Content-Type", "text/html")
            response.end(
              '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="app"></div><script type="module" src="/fixture.tsx"></script>',
            )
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

async function open(t: TestContext, id: string, narrow = false) {
  const page = await browser.newPage({
    viewport: { width: narrow ? 320 : 1150, height: 780 },
  })
  const errors: string[] = []
  const requests: string[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript((mobile) => {
    localStorage.setItem("access_token", "test-token")
    localStorage.setItem("llm4ad-language", mobile ? "zh" : "en")
    if (mobile)
      document.addEventListener("DOMContentLoaded", () =>
        document.documentElement.classList.add("dark"),
      )
  }, narrow)
  await page.route("**/*", (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin === origin && !url.pathname.startsWith("/api/"))
      return route.continue()
    const body = new Map<string, string | Buffer>([
      ["source/paper.md", article],
      ["source/extra.typ", typst],
      ["source/data.tex", tex],
      ["source/paper.pdf", documentBytes()],
      ["source/bad.pdf", "bad data"],
    ]).get(url.searchParams.get("path") ?? "")
    if (
      url.origin !== origin ||
      url.pathname !==
        "/api/v1/llm4ad/papers/workspaces/w/history/source%3Av2/download" ||
      req.headers().authorization !== "Bearer test-token" ||
      req.method() !== "GET" ||
      !body
    ) {
      errors.push(url.toString())
      return route.abort()
    }
    requests.push(url.toString())
    return route.fulfill({ body })
  })
  await page.goto(`${origin}/example#${id}`)
  await page.locator("#opener").click()
  await expect(page.getByTestId("rebuttal-citation-reader")).toBeVisible()
  return {
    page,
    requests,
    select: (value: string) =>
      page.locator(`[data-citation-id="${value}"]`).click(),
  }
}

test("UTF16 overlapping anchors preserve the entire manuscript and the correct return link", async (t) => {
  const { page } = await open(t, "article")
  const raw = page.getByTestId("citation-raw")
  await expect(raw).toBeVisible()
  assert.equal(await raw.textContent(), article)
  const active = raw.locator("mark[data-active=true]")
  assert.equal((await active.allTextContents()).join(""), base.quote)
  await expect(active.first()).toBeInViewport()
  if (process.env.READER_SHOTS)
    await page.screenshot({
      path: "/tmp/ar-citation-reader-text.png",
      animations: "disabled",
    })
  await page.getByTestId("citation-next").click()
  assert.equal((await active.allTextContents()).join(""), "gained accuracy")
  await page.getByRole("button", { name: "Preview", exact: true }).click()
  await expect(
    page.getByTestId("rebuttal-markdown-reader").locator("strong"),
  ).toHaveText("baseline")
  await page.getByRole("button", { name: "Show highlights" }).click()
  await active.first().locator("a").click()
  await expect(page.locator("output")).toHaveText("entry:b")
})

test("a supplied review is local, preserves emoji and CRLF, and narrows by target", async (t) => {
  const { page, requests } = await open(t, "review", true)
  await expect(page.getByTestId("citation-raw")).toBeVisible()
  assert.equal(await page.locator("mark").textContent(), "🎯\r\nwhat")
  await page.getByTestId("citation-filter").selectOption("concern:c")
  await expect(page.locator("[data-citation-id]")).toHaveCount(1)
  await expect(page.getByTestId("citation-next")).toBeDisabled()
  const dialog = page.getByRole("dialog")
  if (process.env.READER_SHOTS)
    await page.screenshot({
      path: "/tmp/ar-citation-reader-mobile.png",
      animations: "disabled",
    })
  assert.ok(
    await dialog.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.clientWidth <= 320,
    ),
  )
  await page.getByTestId("citation-navigate").click()
  await expect(page.locator("output")).toHaveText("concern:c")
  assert.deepEqual(requests, [])
})

test("legacy heading is a visible hint, and stale, mismatched or ambiguous records never highlight", async (t) => {
  const { page, select } = await open(t, "legacy")
  await expect(page.locator("[data-section]")).toBeInViewport()
  await expect(page.locator(".cr-notice")).toContainText("manually")
  for (const id of ["ambiguous", "mismatch", "stale"]) {
    await select(id)
    await expect(page.locator(".cr-notice")).toContainText("manually")
    await expect(page.locator("mark[data-active=true]")).toHaveCount(0)
  }
  await select("supp")
  await expect(page.locator("mark[data-active=true]")).toHaveText("30 trials")
  await select("foreign")
  await expect(page.getByRole("alert")).toBeVisible()
})

test("header opens the manuscript without citations, Escape restores focus", async (t) => {
  const { page } = await open(t, "")
  await expect(page.getByTestId("citation-raw")).toContainText("Experiments")
  await page.keyboard.press("Escape")
  await expect(page.locator("#opener")).toBeFocused()
})

test("local PDF worker draws real pages and multiple normalized highlights, hides stale geometry", async (t) => {
  const { page, select } = await open(t, "pdf")
  const root = page.getByTestId("citation-pdf")
  await expect(root.locator("[data-pdf-page]")).toHaveCount(3)
  const second = root.locator("[data-pdf-page='2']")
  await expect(second.locator("canvas[data-rendered]")).toBeVisible()
  const active = root.locator("[data-active=true]")
  await expect(active).toHaveCount(2)
  await expect(active.first()).toBeInViewport()
  const dimensions = await second.evaluate((el) => {
    const c = el.querySelector("canvas")!
    const rect = el.querySelector("button")!.getBoundingClientRect()
    const tile = el.getBoundingClientRect()
    return {
      x: (rect.left - tile.left) / tile.width,
      y: (rect.top - tile.top) / tile.height,
      color: Array.from(
        c.getContext("2d")!.getImageData(c.width * 0.2, c.height * 0.4, 1, 1)
          .data,
      ),
    }
  })
  assert.ok(
    Math.abs(dimensions.x - 0.15) < 0.001 &&
      Math.abs(dimensions.y - 0.35) < 0.001,
  )
  assert.ok(dimensions.color[2] > dimensions.color[0])
  if (process.env.READER_SHOTS)
    await page.screenshot({
      path: "/tmp/ar-citation-reader-pdf.png",
      animations: "disabled",
    })
  const downloading = page.waitForEvent("download")
  await page.getByRole("link", { name: "Download reference" }).click()
  const original = await downloading
  assert.equal(original.suggestedFilename(), "paper.pdf")
  assert.deepEqual(await readFile(await original.path()), documentBytes())
  await page.getByRole("button", { name: "Next page" }).click()
  await expect(active.last()).toBeInViewport()
  await select("old-pdf")
  await expect(active).toHaveCount(0)
  await expect(root.locator("[data-pdf-page='1']")).toBeInViewport()
  await select("bad-pdf")
  await expect(page.getByRole("alert")).toBeVisible()
})
