import katex from "katex"
import { useLayoutEffect, useRef } from "react"
import type { Components } from "react-markdown"

import "katex/dist/katex.min.css"

/** Use the same KaTeX package as the bundled CSS, including its layout classes. */
function Formula({ text, display }: { text: string; display: boolean }) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    try {
      katex.render(text, host, {
        displayMode: display,
        throwOnError: false,
        trust: false,
        maxSize: 20,
      })
    } catch {
      // Keep even unsupported, partially typed input readable.
      host.textContent = text
    }
  }, [text, display])
  return <span ref={ref} />
}

export const markdownMath: Pick<Components, "pre" | "code"> = {
  // remark-math exposes inline formulae as code and wraps display math in pre.
  pre: ({ node, children }) => {
    const code = node?.children[0]
    const classes = code?.type === "element" && code.properties.className
    if (Array.isArray(classes) && classes.includes("language-math"))
      return children
    return <pre>{children}</pre>
  },
  code: ({ className, children }) => {
    const classes = className?.split(/\s+/)
    if (classes?.includes("language-math"))
      return (
        <Formula
          text={String(children)}
          display={!classes.includes("math-inline")}
        />
      )
    return <code className={className}>{children}</code>
  },
}
