import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"
import type { PaperFinalization } from "../src/client/types.gen.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let cacheDir: string
let origin: string
const chapterPath = "chapters/review.md"
function snapshot(owner: "a" | "b"): PaperFinalization {
  return {
    workspace_id: `workspace-${owner}`,
    source_version_id: `source-${owner}`,
    source_hash: owner.repeat(64),
    entry_paths: [chapterPath],
    chapters: [
      {
        id: "one",
        title: `Chapter ${owner.toUpperCase()}`,
        path: chapterPath,
        content_hash: (owner === "a" ? "c" : "d").repeat(64),
        has_content: true,
        reviewed: false,
      },
    ],
    resolved_template: {
      id: `template-${owner}`,
      name: `Template ${owner.toUpperCase()}`,
      version: "1",
      customized: false,
    },
    template_selected: true,
    confirmed: false,
    result: null,
  }
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-finalization-hook-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
    import {useProposalFinalization} from '@/hooks/useProposalFinalization';
    import Steps from '@/components/Paper/ProposalFinalizationSteps';import i18n from '@/i18n';import '@/index.css';i18n.changeLanguage('en');
    const initial=window.finalizationHookInitial,client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    const revision=owner=>({sourceVersionId:initial[owner].source_version_id,sourceHash:initial[owner].source_hash,entryPaths:initial[owner].entry_paths});
    const key=owner=>['proposal-finalization',initial[owner].workspace_id,revision(owner).sourceVersionId,revision(owner).sourceHash];
    window.finalizationHookCaches=()=>({a:client.getQueryData(key('a')),b:client.getQueryData(key('b'))});
    function App(){
      const[owner,setOwner]=useState('a');const active=initial[owner],rev=revision(owner);
      const state=useProposalFinalization({workspaceId:active.workspace_id,revision:rev,enabled:true,busy:false});
      const data=state.data;window.finalizationReviewSettled=false;
      return <main style={{width:420,padding:16}}>
        <button onClick={()=>setOwner('b')}>Switch to B</button>
        <section data-testid='actual-hook-state' data-active-workspace={active.workspace_id} data-observed-source={data?.source_version_id}>
          <Steps workspaceId={active.workspace_id} revision={rev} chapters={data?.chapters||[]} reviewStatus={data?Object.fromEntries(data.chapters.map(ch=>[ch.path,ch.reviewed])):undefined} onReviewChapter={async(path,reviewed)=>{try{await state.review.mutateAsync({path,reviewed})}finally{window.finalizationReviewSettled=true}}} template={data?.resolved_template||null} templateLoading={state.isLoading} pdf={{result:null,pending:false,canConfirm:false,canExport:false}} onOpenChapter={()=>{}} onChooseTemplate={()=>{}} onRequestAssistant={()=>{}} onOpenPdf={()=>{}}/>
        </section>
      </main>
    }createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><App/></QueryClientProvider>);
  `,
    "finalization-hook-fixture.tsx",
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
        "i18next",
        "react-i18next",
        "lucide-react",
        "radix-ui",
        "class-variance-authority",
        "clsx",
        "tailwind-merge",
        "axios",
      ],
    },
    plugins: [
      tailwindcss(),
      {
        name: "finalization-hook-fixture",
        resolveId(id) {
          if (id === "virtual:finalization-hook") return "\0finalization-hook"
        },
        load(id) {
          if (id === "\0finalization-hook") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (!request.url?.startsWith("/finalization-hook-test"))
              return next()
            response.setHeader("Content-Type", "text/html")
            response.end(
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__finalization-hook"></script></body></html>',
            )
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

test("held A review updates only the A cache after switching the actual hook to B", async () => {
  const a = snapshot("a"),
    b = snapshot("b")
  const updatedA = {
    ...a,
    chapters: a.chapters.map((chapter) => ({
      ...chapter,
      reviewed: true,
      reviewed_at: "2026-12-11T08:20:00Z",
    })),
  }
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const posts: unknown[] = []
  const reads = { a: 0, b: 0 }
  const page = await browser.newPage({ reducedMotion: "reduce" })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const hookBefore = createHash("sha256")
    .update(await readFile(join(root, "src/hooks/useProposalFinalization.ts")))
    .digest("hex")
  await page.route("**/api/**", async (route) => {
    const request = route.request(),
      url = new URL(request.url())
    if (
      request.method() === "POST" &&
      url.pathname ===
        "/api/v1/llm4ad/papers/workspaces/workspace-a/finalization/reviews"
    ) {
      posts.push(request.postDataJSON())
      await held
      await route.fulfill({ json: updatedA })
      return
    }
    if (
      request.method() === "GET" &&
      url.pathname ===
        "/api/v1/llm4ad/papers/workspaces/workspace-a/finalization"
    ) {
      reads.a++
      await route.fulfill({ json: a })
      return
    }
    if (
      request.method() === "GET" &&
      url.pathname ===
        "/api/v1/llm4ad/papers/workspaces/workspace-b/finalization"
    ) {
      reads.b++
      await route.fulfill({ json: b })
      return
    }
    throw new Error(
      `Unexpected fixture request ${request.method()} ${url.pathname}`,
    )
  })
  await page.addInitScript(
    (initial) => {
      localStorage.setItem("llm4ad-language", "en")
      localStorage.setItem("access_token", "fixture-token")
      Object.assign(window, { finalizationHookInitial: initial })
    },
    { a, b },
  )
  try {
    await page.goto(`${origin}/finalization-hook-test`)
    const observed = page.getByTestId("actual-hook-state")
    const chapter = page.locator(`[data-finalization-chapter="${chapterPath}"]`)
    await expect(observed).toHaveAttribute(
      "data-observed-source",
      a.source_version_id,
    )
    await chapter
      .getByRole("button", { name: "Mark reviewed", exact: true })
      .click()
    await expect.poll(() => posts.length).toBe(1)
    assert.deepEqual(posts[0], {
      expected_source_version_id: a.source_version_id,
      expected_source_hash: a.source_hash,
      path: chapterPath,
      content_hash: a.chapters[0].content_hash,
      reviewed: true,
    })
    await page.getByRole("button", { name: "Switch to B", exact: true }).click()
    await expect(observed).toHaveAttribute(
      "data-observed-source",
      b.source_version_id,
    )
    await expect(chapter).toHaveAttribute("data-chapter-reviewed", "false")
    await expect(page.getByTestId("proposal-finalization-template")).toHaveText(
      "Template B · 1",
    )
    const bReadsBeforeRelease = reads.b
    release()
    await expect
      .poll(() =>
        page.evaluate(
          "window.finalizationHookCaches().a?.chapters[0].reviewed",
        ),
      )
      .toBe(true)
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
    const caches = await page.evaluate("window.finalizationHookCaches()")
    assert.deepEqual(caches.a, updatedA)
    assert.deepEqual(caches.b, b)
    await expect(observed).toHaveAttribute(
      "data-active-workspace",
      b.workspace_id,
    )
    await expect(observed).toHaveAttribute(
      "data-observed-source",
      b.source_version_id,
    )
    await expect(chapter).toHaveAttribute("data-chapter-reviewed", "false")
    await expect(page.getByTestId("proposal-finalization-template")).toHaveText(
      "Template B · 1",
    )
    assert.equal(
      reads.b,
      bReadsBeforeRelease,
      "A late response must be safe without a B refetch masking cache pollution",
    )
    assert.equal(posts.length, 1)
    assert.deepEqual(errors, [])
    const hookAfter = createHash("sha256")
      .update(
        await readFile(join(root, "src/hooks/useProposalFinalization.ts")),
      )
      .digest("hex")
    assert.equal(
      hookAfter,
      hookBefore,
      "Hook source changed during this regression run",
    )
    await writeFile(
      "/tmp/llm4ad-finalization-hook-race-proof.json",
      JSON.stringify(
        {
          hookBefore,
          hookAfter,
          posts,
          reads,
          caches,
          bUnreviewed: true,
          bSource: b.source_version_id,
          bTemplate: b.resolved_template.id,
        },
        null,
        2,
      ),
    )
  } finally {
    release()
    await page.close()
  }
})
