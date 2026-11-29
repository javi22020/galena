export { cn } from "cn"

/** Text to put between two characters, with a space on each side where it would touch a word. */
export function spaced(before: string, text: string, after: string): string {
  const glue = (char: string) => (char && !/\s/.test(char) ? ' ' : '')
  return glue(before) + text + glue(after)
}
