import assert from "node:assert/strict"
import { test } from "node:test"
import type { Element, Root, RootContent } from "hast"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { unified } from "unified"
import { VFile } from "vfile"
import { rehypeProposalSelection } from "../src/lib/proposalTextSelection.ts"

function render(source: string) {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype)
  const tree = processor.runSync(processor.parse(source)) as Root
  rehypeProposalSelection()(tree, new VFile(source))
  return tree
}

function elements(tree: Root | Element): Element[] {
  return tree.children.flatMap((node) =>
    node.type === "element" ? [node, ...elements(node)] : [],
  )
}

function mapped(tree: Root) {
  return elements(tree).filter(
    (element) => element.properties["data-proposal-source-start"] !== undefined,
  )
}

function value(element: Element): string {
  return element.children
    .map((child) =>
      child.type === "text"
        ? child.value
        : child.type === "element"
          ? value(child)
          : "",
    )
    .join("")
}

test("proposal selection: repeated bold passages retain distinct official source offsets", () => {
  const passage = "Repeated **same** and [link](https://example.invalid)."
  const source = `${passage}\n\n${passage}`
  const tree = render(source)
  const repeats = mapped(tree).filter((node) => value(node) === "same")
  assert.equal(repeats.length, 2)
  assert.equal(repeats[0].properties["data-proposal-source-start"], 11)
  assert.equal(
    repeats[1].properties["data-proposal-source-start"],
    passage.length + 13,
  )
  assert.equal(
    repeats[1].properties["data-proposal-source-end"],
    passage.length + 17,
  )
  assert.equal(
    value(elements(tree).find((node) => node.tagName === "a")!),
    "link",
  )
})

test("proposal selection: Chinese and emoji use Markdown UTF-16 code units", () => {
  const tree = render("中文 **😀甲**")
  const node = mapped(tree).find((element) => value(element) === "😀甲")!
  assert.ok(node)
  assert.equal(node.properties["data-proposal-source-start"], 5)
  assert.equal(node.properties["data-proposal-source-end"], 8)
})

test("proposal selection: escaped punctuation and entities stay source-backed", () => {
  const source = "\\*转义\\* &amp; &#x1f600; &NotEqualTilde; \\&amp;"
  const tree = render(source)
  const nodes = mapped(tree)
  assert.equal(nodes.length, 1)
  assert.equal(value(nodes[0]), "*转义* & 😀 ≂̸ &amp;")
  assert.equal(nodes[0].properties["data-proposal-source-start"], 0)
  assert.equal(nodes[0].properties["data-proposal-source-end"], source.length)
})

test("proposal selection: CRLF display normalization retains the exact original document", () => {
  const source = "第一行😀\r\n第二行\r第三行"
  const tree = render(source)
  const nodes = mapped(tree)
  assert.equal(nodes.length, 1)
  assert.equal(value(nodes[0]), "第一行😀\n第二行\n第三行")
  assert.equal(nodes[0].properties["data-proposal-source-end"], source.length)
  const document = elements(tree).find(
    (node) => node.properties["data-proposal-selection-document"] !== undefined,
  )!
  assert.ok(document)
  assert.equal(
    JSON.parse(String(document.properties["data-proposal-selection-document"])),
    source,
  )
})

test("proposal selection: missing or unprovable positions are marked unsupported", () => {
  const tree: Root = {
    type: "root",
    children: [
      { type: "text", value: "generated evidence" },
      {
        type: "text",
        value: "different evidence",
        position: {
          start: { line: 1, column: 1, offset: 0 },
          end: { line: 1, column: 5, offset: 4 },
        },
      },
    ],
  }
  rehypeProposalSelection()(tree, new VFile("real"))
  assert.equal(mapped(tree).length, 0)
  assert.equal(
    elements(tree).filter(
      (node) => node.properties["data-proposal-selection-unsupported"],
    ).length,
    2,
  )
})

test("proposal selection: image, code and generated math never receive prose offsets", () => {
  const source = "before ![alt](image.svg) `code` after"
  const tree = render(source)
  const math: Element = {
    type: "element",
    tagName: "span",
    properties: { className: ["katex"] },
    children: [
      {
        type: "text",
        value: "before",
        position: {
          start: { line: 1, column: 1, offset: 0 },
          end: { line: 1, column: 7, offset: 6 },
        },
      },
    ],
  }
  tree.children.push(math)
  rehypeProposalSelection()(tree, new VFile(source))
  for (const node of elements(tree).filter(
    (element) => ["img", "code"].includes(element.tagName) || element === math,
  )) {
    assert.ok(node.properties["data-proposal-selection-unsupported"])
    assert.equal(node.properties["data-proposal-source-start"], undefined)
    assert.equal(
      elements(node).filter(
        (child) => child.properties["data-proposal-source-start"] !== undefined,
      ).length,
      0,
    )
  }
})

test("proposal selection: uncertain indentation removal is rejected rather than guessed", () => {
  const tree = render("- first\r\n  next")
  assert.equal(mapped(tree).length, 0)
  assert.ok(
    elements(tree).some(
      (node) => node.properties["data-proposal-selection-unsupported"],
    ),
  )
})

test("proposal selection: annotation is idempotent and does not add layout containers", () => {
  const source = "Plain **bold** text."
  const tree = render(source)
  const first = JSON.stringify(tree)
  rehypeProposalSelection()(tree, new VFile(source))
  assert.equal(JSON.stringify(tree), first)
  assert.equal(tree.children[0].type, "element")
  assert.equal((tree.children[0] as Element).tagName, "p")
  assert.equal(
    elements(tree).filter((node) => node.tagName === "div").length,
    0,
  )
})

test("proposal selection: invalid offsets and surrogate fragments cannot create targets", () => {
  for (const position of [
    {
      start: { line: 1, column: 1, offset: -1 },
      end: { line: 1, column: 2, offset: 1 },
    },
    {
      start: { line: 1, column: 1, offset: 0 },
      end: { line: 1, column: 5, offset: 40 },
    },
    {
      start: { line: 1, column: 1, offset: 1 },
      end: { line: 1, column: 2, offset: 2 },
    },
  ]) {
    const tree: Root = {
      type: "root",
      children: [{ type: "text", value: "\ude00", position }] as RootContent[],
    }
    rehypeProposalSelection()(tree, new VFile("😀"))
    assert.equal(mapped(tree).length, 0)
  }
})
