import assert from "node:assert/strict"
import test from "node:test"

import { demoWorkspace } from "../src/components/ResearchDemo/demoData.ts"
import {
  type DemoRevision,
  demoHistory,
} from "../src/components/ResearchDemo/demoHistory.ts"

const scope = "research-demo-local-test"
const base = `/api/v1/llm4ad/papers/workspaces/${scope}/history`
const filename = "7-研究方法.md"
const path = `source/${filename}`
const draft = "真实组件 · 同一文件 🚌\r\n方法一"
const after = `${draft}\r\n方法二`
function revision(
  version: number,
  files: Record<string, string>,
  workspace = scope,
): DemoRevision {
  const source = demoWorkspace(
    "proposal",
    workspace,
    "Example",
    Object.keys(files),
  ).source_versions?.[0]
  assert.ok(source)
  return {
    source: {
      ...source,
      id: `draft-${version}`,
      version,
      content_hash: `hash-${version}`,
    },
    files,
  }
}
const versions = [
  revision(1, { [filename]: draft, "keep.md": "kept", "empty.md": "" }),
  revision(2, { [filename]: after, "keep.md": "kept", "new.md": "added" }),
]
const compare = `${base}/compare?base_id=source%3Adraft-1&target_id=source%3Adraft-2`
const file = `${base}/source%3Adraft-1/file?${new URLSearchParams({ path })}`

test("local comparisons expose exact UTF-8 sizes, paths and revision order", async () => {
  const read = demoHistory(versions)
  const history = await (await read(base)).json()
  assert.equal(history.current_revision_id, "source:draft-2")
  assert.equal(history.current_state_hash, "hash-2")
  assert.deepEqual(
    history.revisions.map((r: { id: string; is_current: boolean }) => [
      r.id,
      r.is_current,
    ]),
    [
      ["source:draft-2", true],
      ["source:draft-1", false],
    ],
  )
  const delta = await (await read(compare)).json()
  assert.deepEqual(delta.counts, {
    added: 1,
    deleted: 1,
    modified: 1,
    unchanged: 1,
  })
  assert.deepEqual(delta.files[0], {
    path,
    status: "modified",
    mime_type: "text/markdown",
    binary: false,
    before_size: Buffer.byteLength(draft),
    after_size: Buffer.byteLength(after),
  })
  const original = await (await read(file)).json()
  assert.equal(original.content, draft)
  assert.equal(original.path, path)
  assert.equal(original.exists, true)
  const bytes = await (
    await read(file.replace("/file?", "/download?"))
  ).arrayBuffer()
  assert.deepEqual(Buffer.from(bytes), Buffer.from(draft))
  assert.equal(
    (await (await read(file.replace("draft-1", "draft-2"))).json()).content,
    after,
  )
})

test("history accepts only local source files and never restores or retries a write", async () => {
  const read = demoHistory(versions)
  for (const route of [
    file.replace(scope, "foreign"),
    file.replace("draft-1", "draft-3"),
    file.replace("source%2F", "output%2F"),
    file.replace("source%2F", "source%2F..%2F"),
    file.replace("/file?", "/restore?"),
    file.replace("source%3Adraft-1", "%XX"),
    compare.replace("draft-1", "foreign"),
    `${base}/packages`,
  ]) {
    assert.equal((await read(route)).status, 404, route)
  }
  assert.equal((await demoHistory([])(base)).status, 404)
  assert.equal((await read(`${base}/restore`, { method: "POST" })).status, 405)
  assert.equal((await read(file, { method: "PUT" })).status, 405)
  const signal = AbortSignal.abort()
  await assert.rejects(read(file, { signal }), { name: "AbortError" })
  const foreign = revision(9, { [filename]: "another example" }, "foreign")
  const mixed = demoHistory([foreign, ...versions])
  assert.equal((await mixed(file.replace("draft-1", "draft-9"))).status, 404)
  assert.equal((await (await mixed(base)).json()).revisions.length, 2)
})
