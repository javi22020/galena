/** The port a `--port` value names, or null if it is not one; 0 asks for any free port. */
export function parsePort(value: string): number | null {
  if (!/^\d{1,5}$/.test(value)) return null
  const port = Number(value)
  return port <= 65535 ? port : null
}
