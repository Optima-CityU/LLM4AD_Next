/** Detect native command dispatch without rewriting ordinary author text. */
export function isNativeAgentCommand(text: string): boolean {
  return /^[\s\uFEFF]*\//u.test(text)
}
