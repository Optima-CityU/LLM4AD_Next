import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, expect } from "@playwright/test"
import tailwindcss from "@tailwindcss/vite"
import { createServer, transformWithEsbuild, type ViteDevServer } from "vite"

const root = fileURLToPath(new URL("..", import.meta.url))
let browser: Browser
let server: ViteDevServer
let cacheDir: string
let origin: string

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "llm4ad-agent-whitespace-"))
  const app = await transformWithEsbuild(
    `
    import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
    import {AgentElementView,AgentMessageView} from '@/components/AgentBridge/AgentElements';
    import {projectAgentElements,elementExpansionKeys} from '@/components/AgentBridge/agentElementsModel';
    import i18n from '@/i18n';import '@/index.css';import '@/components/AgentBridge/AgentBridge.css';
    i18n.changeLanguage('en');window.whitespaceEvidence={edits:0,answers:0};
    function App(){
      const[state,setState]=useState(window.whitespaceInitial),[overrides,setOverrides]=useState(new Map());
      window.whitespaceUpdate=patch=>setState(old=>({...old,...patch}));
      const props={canEdit:true,onEdit:()=>window.whitespaceEvidence.edits++,onOpenArtifact:()=>{},onAnswer:async()=>{window.whitespaceEvidence.answers++}};
      const expand=(node,open)=>setOverrides(old=>{const next=new Map(old);for(const key of elementExpansionKeys(node)){next.delete(key);next.set(key,open)}return next});
      return <main className='agent-bridge' style={{maxWidth:900,margin:'auto',padding:24}} data-whitespace-fixture=''>
        <section data-direct-blank=''>{(state.direct||[]).map(message=><AgentMessageView key={message.id} message={message} {...props}/>)}</section>
        <section data-projected=''>{projectAgentElements(state.messages||[]).map(node=><AgentElementView key={node.id} node={node} {...props} expandedIds={new Set([...overrides].filter(([,open])=>open).map(([key])=>key))} openOverrides={overrides} onExpandedChange={expand}/>)}</section>
        {state.editor && <section data-preserved-editor=''><AgentMessageView {...props} message={state.editor} editingMessageId={state.editor.id} editingContent={<textarea aria-label='Preserved historical editor' defaultValue='Unsent historical revision'/>}/></section>}
      </main>
    }
    createRoot(document.getElementById('root')).render(<App/>);
    `,
    "agent-whitespace-fixture.tsx",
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
        name: "agent-whitespace-fixture",
        resolveId(id) {
          if (id === "virtual:agent-whitespace") return "\0agent-whitespace"
        },
        load(id) {
          if (id === "\0agent-whitespace") return app.code
        },
        configureServer(vite) {
          vite.middlewares.use((request, response, next) => {
            if (!request.url?.startsWith("/whitespace-test")) return next()
            response.setHeader("Content-Type", "text/html")
            response.end(
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/__x00__agent-whitespace"></script></body></html>',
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

async function open(state: Record<string, unknown>) {
  const page = await browser.newPage({ reducedMotion: "reduce" })
  const errors: string[] = []
  let requests = 0
  page.on("pageerror", (error) => errors.push(error.message))
  await page.route("**/api/**", (route) => {
    requests++
    return route.abort()
  })
  await page.addInitScript((whitespaceInitial) => {
    Object.assign(window, { whitespaceInitial })
  }, state)
  await page.goto(`${origin}/whitespace-test`)
  await expect(page.locator("[data-whitespace-fixture]")).toBeVisible()
  return {
    page,
    verify() {
      assert.equal(requests, 0)
      assert.deepEqual(errors, [])
    },
  }
}

const prose = (id: string, content: unknown, patch = {}) => ({
  id,
  role: "assistant",
  kind: "text",
  turn_id: "turn",
  content,
  ...patch,
})
const tool = (id: string) => ({
  id,
  role: "assistant",
  kind: "tool",
  turn_id: "turn",
  tool_use_id: id,
  tool_name: "Read",
  parent_tool_use_id: null,
  status: "completed",
  input: { file_path: `${id}.py` },
  content: `Original ${id} result`,
})

test("ordinary blank prose renders neither a leaf nor Copy control and creates no grouping boundary", async () => {
  const blanks = [
    prose("space", " "),
    prose("lines", "\n\t\r"),
    prose("array", [{ type: "text", text: " " }, "\n"]),
    prose("null", null),
    prose("missing", undefined),
    prose("null-kind", " ", { kind: null }),
  ]
  const { page, verify } = await open({
    direct: blanks,
    messages: [tool("first"), ...blanks, tool("last")],
    editor: { id: "blank-user", role: "user", kind: "text", content: "" },
  })
  const direct = page.locator("[data-direct-blank]")
  assert.equal(await direct.locator(".agent-message").count(), 0)
  assert.equal(
    await direct
      .getByRole("button", { name: "Copy message", exact: true })
      .count(),
    0,
  )
  await expect(page.locator("[data-agent-run]")).toHaveCount(1)
  await expect(page.locator("[data-agent-run]")).toHaveAttribute(
    "data-call-count",
    "2",
  )
  await expect(
    page.getByRole("textbox", { name: "Preserved historical editor" }),
  ).toHaveValue("Unsent historical revision")
  assert.equal(
    await page.evaluate("window.whitespaceInitial.messages.length"),
    8,
  )
  verify()
})

test("qualified group/call IDs stay distinct and meaningful text returns at its native identity", async () => {
  const messages = [tool("first"), prose("placeholder", " "), tool("last")]
  const { page, verify } = await open({ messages })
  const group = page.locator("[data-agent-run]")
  assert.equal(await group.count(), 1)
  await group.locator(":scope > [data-agent-run-trigger]").click()
  await expect(group.locator("[data-agent-call]")).toHaveCount(2)
  const identities = await page
    .locator("[data-agent-element-id]")
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-agent-element-id")),
    )
  assert.deepEqual(identities, ["tools:first", "tool:first", "tool:last"])
  await page.evaluate(
    (messages) => {
      ;(window as any).whitespaceUpdate({ messages })
    },
    [
      messages[0],
      { ...messages[1], content: "The actual narrative." },
      messages[2],
    ],
  )
  await expect(
    page.locator('[data-message-id="placeholder"].agent-message'),
  ).toContainText("The actual narrative.")
  await expect(
    page.getByRole("button", { name: "Copy message", exact: true }),
  ).toHaveCount(1)
  assert.equal(
    await page.evaluate("window.whitespaceInitial.messages[1].content"),
    " ",
  )
  verify()
})

test("mixed structured content and genuine non-prose records remain represented", async () => {
  const { page, verify } = await open({
    messages: [
      prose("structured", [
        { type: "text", text: " " },
        { type: "future-block", payload: "Retained native evidence" },
      ]),
      prose("user", " ", { role: "user" }),
      prose("error", "", { kind: "error" }),
      prose("thought", " ", { kind: "thinking" }),
      tool("evidence"),
    ],
  })
  await expect(
    page.locator('[data-message-id="structured"].agent-message'),
  ).toContainText("Retained native evidence")
  await expect(
    page.locator('[data-message-id="user"].agent-message'),
  ).toHaveCount(1)
  await expect(
    page.locator('[data-message-id="error"].agent-message'),
  ).toHaveCount(1)
  await expect(page.locator(".agent-trace-thought")).toHaveCount(1)
  await expect(page.locator('[data-tool-call-id="evidence"]')).toHaveCount(1)
  assert.deepEqual(await page.evaluate("window.whitespaceEvidence"), {
    edits: 0,
    answers: 0,
  })
  verify()
})
