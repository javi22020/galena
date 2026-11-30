// userAgentData is not in every browser; navigator.platform is the deprecated fallback.
const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform

export const mac = /Mac|iPhone|iPad/.test(platform)

/** How the platform's shortcut modifier is written: "⌘K" or "Ctrl K". The app's own shortcuts are in shortcuts.ts. */
export const shortcut = (key: string) => (mac ? `⌘${key}` : `Ctrl ${key}`)

/** How Alt is written: "⌥C" or "Alt C". */
export const altShortcut = (key: string) => (mac ? `⌥${key}` : `Alt ${key}`)
