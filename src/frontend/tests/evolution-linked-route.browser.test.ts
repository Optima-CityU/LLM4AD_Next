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
let cacheDir: string
let server: ViteDevServer
let browser: Browser
let origin: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "evolution-linked-route-"))
  // Mount the file route itself. Only replace the heavy task workspace and
  // unrelated panels, keeping selection, the list, tree and copy hook real.
  const app = await transformWithEsbuild(
    `
    import { StrictMode } from "react"
    import { createRoot } from "react-dom/client"
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
    import { createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"
    import { Route as layout } from "@/routes/_layout_evolution"
    import { useEvolution } from "@/hooks/useEvolution"
    import { useCopyBeforeRun } from "@/hooks/useCopyBeforeRun"
    import TaskVersionTree from "@/components/Evolution/TaskVersionTree"
    import { Llm4AdTasksService as tasks, Llm4AdProjectsService, Llm4AdAutodesignService,
      Llm4AdProvidersService, Llm4AdUserDefaultModelsService } from "@/client"
    import "@/i18n"
    import "@/index.css"

    const client = new QueryClient({defaultOptions:{queries:{retry:false}}})
    const task = (id,tag,day) => ({
      id,tag,name:tag,project_id:"project",status:"completed",created_time:"2026-12-0"+day,
      updated_time:"2026-12-10", ...(day>1 && {group_id:"family",parent_id:"family"}),
    })
    const unrelated = task("other","Unrelated family",1)
    const family = {...task("family","Imported family",1),active_child_id:JSON.parse(sessionStorage.active ?? '"sibling"')}
    const roots=[unrelated,family]
    const children = [task("imported","Original version",2),task("sibling","Sibling version",3)]
    const branch = {...task("branch","New branch",4),status:"uninitialized"}
    if (sessionStorage.copied) children.push(branch)
    Llm4AdProjectsService.getProject=async()=>({id:"project",name:"Project"})
    Llm4AdAutodesignService.listSessions=async()=>({items:[]})
    Llm4AdProvidersService.listProviders=async()=>[]
    Llm4AdUserDefaultModelsService.getUserDefaultModel=async()=>({})
    tasks.listTasks=async()=>({items:[...roots],total:roots.length})
    tasks.getTaskTree=async()=>({root:family,children})
    window.logs=new Set()
    window.requested=[]
    tasks.getTask=async({taskId})=>{
      window.requested.push(taskId)
      if (taskId==="imported" && sessionStorage.fail==="yes") throw Error("offline")
      if (taskId==="imported" && sessionStorage.hold) {
        await new Promise(resolve=>{ window.releaseLink=resolve })
      }
      if (taskId==="foreign") return {...unrelated,id:taskId,project_id:"elsewhere"}
      const row=[...roots,...children].find(t=>t.id===taskId)
      if (!row) throw Error("missing")
      return {...row}
    }
    tasks.setActiveChild=async({requestBody})=>{
      family.active_child_id=requestBody.child_id
      sessionStorage.active=JSON.stringify(requestBody.child_id)
    }
    tasks.copyTask=async({requestBody})=>{
      if (!requestBody?.is_child) {
        const copy=task("copy","Independent copy",1)
        roots.push(copy)
        return copy
      }
      if(sessionStorage.failCopy) throw Error("copy failed")
      sessionStorage.copied="yes"
      children.push(branch)
      return branch
    }
    function Workspace() {
      const {effectiveTaskId,selectedTask,designSessionId}=useEvolution()
      const {withCopyIfNeeded}=useCopyBeforeRun(client.getQueryData(["getTask",effectiveTaskId]))
      return <>
        <output data-testid="effective">{designSessionId || effectiveTaskId}</output>
        {selectedTask && <TaskVersionTree/>}
        {effectiveTaskId && <button onClick={()=>withCopyIfNeeded(async()=>{}).catch(e=>document.body.dataset.error=e.message)}>Branch</button>}
      </>
    }
    const parent=createRootRoute()
    layout.update({id:"/_layout_evolution",getParentRoute:()=>parent})
    const child=createRoute({getParentRoute:()=>layout,path:"/evolution",component:Workspace})
    const router=createRouter({routeTree:parent.addChildren([layout.addChildren([child])])})
    window.openLink=(taskId)=>router.navigate({to:"/evolution",search:{projectId:"project",taskId}})
    window.releaseAndSettle=async()=>{
      window.releaseLink()
      await client.getQueryCache().find({queryKey:["getTask","imported"]}).promise
      await new Promise(requestAnimationFrame)
    }
    createRoot(document.getElementById("root")).render(<StrictMode>
      <QueryClientProvider client={client}><RouterProvider router={router}/></QueryClientProvider>
    </StrictMode>)
    `,
    "test.tsx",
    { loader: "tsx", jsx: "automatic", target: "esnext" },
  )
  server = await createServer({
    root,
    configFile: false,
    cacheDir,
    envFile: false,
    resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: {
      noDiscovery: true,
      include:
        `react react-dom react-dom/client react/jsx-runtime react/jsx-dev-runtime
        @tanstack/react-query @tanstack/react-router @hookform/resolvers/zod react-hook-form
        i18next react-i18next lucide-react radix-ui class-variance-authority zod clsx next-themes tailwind-merge sonner axios`.split(
          /\s+/,
        ),
    },
    plugins: [
      tailwindcss(),
      {
        name: "linked-route-fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "/fixture.tsx") return "\0linked-route"
          if (id.endsWith("/hooks/useAuth")) return "\0auth"
          if (
            /\/(HelpMenu|LanguageToggle|ThemeToggle|ConnectionStatus|EvolutionRightPanel|ShortcutsHelp|TechBackground|ProjectMemoryDialog|DemoEvolutionTour|VersionCompareDialog|useEvolutionNodes|useTaskLogs)$/.test(
              id,
            )
          )
            return "\0omitted"
        },
        load(id) {
          if (id === "\0linked-route") return app.code
          if (id === "\0auth")
            return "export default ()=>({}); export const isLoggedIn=()=>true"
          if (id === "\0omitted")
            return `export default ()=>null
              export const CollapsedRightPanelActions=()=>null, AutoResearchHelpMenu=()=>null
              export const useEvolutionNodes=()=>({data:{maxGeneration:0}})
              export const useTaskLogs=(id,_,enabled)=>{if(enabled) window.logs.add(id); return {entries:[]}}`
        },
        configureServer(vite) {
          vite.middlewares.use("/evolution", (_, response) => {
            response.setHeader("content-type", "text/html")
            response.end(
              '<!doctype html><div id="root"></div><script type="module" src="/fixture.tsx"></script>',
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

async function fixture(
  t: TestContext,
  search = "projectId=project&taskId=imported",
  fail = false,
) {
  const page = await browser.newPage({
    serviceWorkers: "block",
    locale: "en-US",
  })
  const errors: string[] = []
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin && !url.pathname.startsWith("/api/"))
      return route.continue()
    errors.push(url.href)
    return route.abort()
  })
  await page.addInitScript((fail) => {
    if (fail) sessionStorage.fail = "yes"
  }, fail)
  await page.goto(`${origin}/evolution?${search}`)
  await expect(
    page.locator("aside").getByRole("button", { name: /Unrelated family/ }),
  ).toBeVisible()
  return page
}

async function expectVersion(page: Page, id: string) {
  await expect(page.getByTestId("effective")).toHaveText(id)
  await expect
    .poll(() => new URL(page.url()).searchParams.get("taskId"))
    .toBe(id)
}

test("a missing import never opens the first family and Retry restores the exact child", async (t) => {
  const page = await fixture(t, undefined, true)
  await expect(page.getByRole("alert")).toHaveText("Unable to load task data")
  assert.deepEqual(await page.evaluate("Array.from(window.logs)"), [])
  await page.evaluate(() => sessionStorage.removeItem("fail"))
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expectVersion(page, "imported")
  await expect(page.getByRole("alert")).toHaveCount(0)
  assert.deepEqual(await page.evaluate("Array.from(window.logs)"), ["imported"])
})

test("an explicit sibling switch survives reload with the same URL selection", async (t) => {
  const page = await fixture(t)
  await expectVersion(page, "imported")
  await page.getByRole("button", { name: /Original version/ }).click()
  await page.getByText("Sibling version", { exact: true }).click()
  await expectVersion(page, "sibling")
  await page.reload()
  await expectVersion(page, "sibling")
  await page.getByRole("button", { name: /Sibling version/ }).click()
  await page
    .locator("[data-slot=popover-content]")
    .getByText("Imported family", { exact: true })
    .click()
  await expectVersion(page, "family")
  await page.reload()
  await expectVersion(page, "family")
})

test("only a successful copy changes the selected URL and reloads the new branch", async (t) => {
  const page = await fixture(t)
  await expectVersion(page, "imported")
  await page.evaluate(() => {
    sessionStorage.failCopy = "yes"
  })
  await page.getByRole("button", { name: "Branch", exact: true }).click()
  await expect(page.locator("body")).toHaveAttribute(
    "data-error",
    "copy failed",
  )
  await expectVersion(page, "imported")
  await page.evaluate(() => sessionStorage.removeItem("failCopy"))
  await page.getByRole("button", { name: "Branch", exact: true }).click()
  await expectVersion(page, "branch")
  await page.reload()
  await expectVersion(page, "branch")
})

test("project defaults and active root links stay distinct from explicit child links", async (t) => {
  const page = await fixture(t, "projectId=project")
  await expect(page.getByTestId("effective")).toHaveText("other")
  assert.equal(new URL(page.url()).searchParams.has("taskId"), false)
  await page
    .locator("aside")
    .getByRole("button", { name: /Imported family/ })
    .click()
  await expect(page.getByTestId("effective")).toHaveText("sibling")
  assert.equal(new URL(page.url()).searchParams.get("taskId"), "family")
  await page.reload()
  await expect(page.getByTestId("effective")).toHaveText("sibling")
  await page.evaluate('window.openLink("imported")')
  await expectVersion(page, "imported")
})

test("a foreign task hides prior controls and manual selection wins over a late detail response", async (t) => {
  const page = await fixture(t, "projectId=project&taskId=other")
  await expectVersion(page, "other")
  await page.evaluate('window.openLink("foreign")')
  await expect(page.getByRole("alert")).toHaveText("Unable to load task data")
  await expect(
    page.getByRole("button", { name: "Branch", exact: true }),
  ).toHaveCount(0)
  await page.evaluate(() => {
    sessionStorage.hold = "yes"
  })
  await page.evaluate('window.openLink("imported")')
  await page.waitForFunction('typeof window.releaseLink === "function"')
  await page
    .locator("aside")
    .getByRole("button", { name: /Unrelated family/ })
    .click()
  await expectVersion(page, "other")
  await page.evaluate("window.releaseAndSettle()")
  await expectVersion(page, "other")
  assert.deepEqual(await page.evaluate("Array.from(window.logs)"), ["other"])
})

test("AutoDesign and demo modes do not resolve a stray task parameter", async (t) => {
  const page = await fixture(
    t,
    "projectId=project&designSessionId=draft&taskId=imported",
  )
  await expect(page.getByTestId("effective")).toHaveText("draft")
  assert.deepEqual(await page.evaluate("window.requested"), [])
  await page.goto(
    `${origin}/evolution?projectId=__demo_project__&taskId=imported`,
  )
  await expect(page.getByTestId("effective")).toBeAttached()
  await expect(page.getByRole("alert")).toHaveCount(0)
  assert.deepEqual(await page.evaluate("window.requested"), [])
})

test("retrying an import in an existing project does not reopen the prior family", async (t) => {
  const page = await fixture(t, "projectId=project&taskId=other", true)
  await expectVersion(page, "other")
  await page.evaluate('window.openLink("imported")')
  await expect(page.getByRole("alert")).toHaveText("Unable to load task data")
  await page.evaluate('window.logs.clear();sessionStorage.removeItem("fail")')
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await expectVersion(page, "imported")
  assert.deepEqual(await page.evaluate("Array.from(window.logs)"), ["imported"])
})

test("copying a family from the sidebar can leave a missing task link", async (t) => {
  const page = await fixture(t, undefined, true)
  await expect(page.getByRole("alert")).toHaveText("Unable to load task data")
  const row = page
    .locator("aside .group")
    .filter({ hasText: "Unrelated family" })
  await row.getByRole("button", { name: "Copy Task" }).click()
  await page.getByRole("button", { name: "Confirm Copy" }).click()
  await expectVersion(page, "copy")
})
