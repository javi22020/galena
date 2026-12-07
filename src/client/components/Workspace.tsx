import { Ellipsis, Moon, PanelLeft, PanelRight, Settings2, Sun, Waypoints } from 'lucide-react'
import { motion } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { AGENT_OVERLAY, EXPLORER_OVERLAY, PANEL_SHARE, useMediaQuery, type Side } from '@/lib/layout'
import { smooth } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { codeFonts, textFonts } from '../../shared/fonts'
import { redrawDiagrams } from '../diagram'
import { useShortcut } from '../shortcuts'
import { editorHooks, resizePanel, setDrawer, setModal, toggleAgent, toggleExplorer, useStore } from '../store'
import { toggleTheme, useTheme } from '../theme'
import { AgentPanel } from './AgentPanel'
import { Editor } from './Editor'
import { GitDiff } from './GitDiff'
import { GraphView } from './Graph'
import { IconButton } from './IconButton'
import { ImageView } from './ImageView'
import { MergeResolver } from './MergeResolver'
import { Palette } from './Palette'
import { Settings } from './Settings'
import { Sidebar } from './Sidebar'
import { ThemeToggle } from './ThemeToggle'

/**
 * The main screen: sidebar, editor and agent panel side by side. A panel that
 * does not fit beside the editor is laid over it instead, and opened on demand.
 */
export function Workspace() {
  const fontSize = useStore((s) => s.settings.editor.fontSize)
  const fonts = useStore((s) => s.settings.editor.fonts)
  const accent = useStore((s) => s.settings.accent)
  // Not the whole layout: the widths change on every pointer move of a Resizer, and only the panels use them.
  const showLeft = useStore((s) => s.layout.showLeft)
  const showRight = useStore((s) => s.layout.showRight)
  const drawer = useStore((s) => s.drawer)
  const explorerOverlay = useMediaQuery(EXPLORER_OVERLAY)
  const agentOverlay = useMediaQuery(AGENT_OVERLAY)

  const explorerOpen = explorerOverlay ? drawer === 'explorer' : showLeft
  const agentShown = agentOverlay ? drawer === 'agent' : showRight

  useShortcut('palette', () => setModal('palette'))
  useShortcut('save', () => void editorHooks.flush())

  // On the root, unlike the fonts: dialogs, menus and the colours read for
  // diagrams are outside this element. Set before the first paint.
  useLayoutEffect(() => {
    const root = document.documentElement.style
    if (accent) root.setProperty('--brand-pick', accent)
    redrawDiagrams()
    return () => void root.removeProperty('--brand-pick')
  }, [accent])

  return (
    <div
      className="flex h-full"
      style={
        {
          '--editor-font-size': `${fontSize}px`,
          '--editor-font-heading': textFonts[fonts.heading].family,
          '--editor-font-text': textFonts[fonts.text].family,
          '--editor-font-code': codeFonts[fonts.code].family,
        } as CSSProperties
      }
    >
      {/* While a panel is open over the editor, the rest of the page is out of
          reach, so Tab and screen readers stay in the panel as in a dialog. */}
      <SidePanel
        side="left"
        open={explorerOpen}
        overlay={explorerOverlay}
        covered={drawer === 'agent'}
        onResize={(dx) => resizePanel('left', dx)}
      >
        <Sidebar />
      </SidePanel>
      <Editor
        inert={drawer !== null}
        leading={
          <>
            <IconButton label="Toggle explorer" active={explorerOpen} onClick={toggleExplorer}>
              <PanelLeft />
            </IconButton>
            <Divider />
          </>
        }
        trailing={
          <>
            <span className="flex items-center gap-1 max-md:hidden">
              <IconButton label="Graph" onClick={() => setModal('graph')}>
                <Waypoints />
              </IconButton>
              <IconButton label="Settings" onClick={() => setModal('settings')}>
                <Settings2 />
              </IconButton>
              <ThemeToggle />
            </span>
            <MoreMenu />
            <Divider />
            <IconButton label="Toggle agent panel" active={agentShown} onClick={toggleAgent}>
              <PanelRight />
            </IconButton>
          </>
        }
      />
      <SidePanel
        side="right"
        open={agentShown}
        overlay={agentOverlay}
        covered={drawer === 'explorer'}
        onResize={(dx) => resizePanel('right', -dx)}
      >
        <AgentPanel />
      </SidePanel>

      <Palette />
      <GraphView />
      <Settings />
      <GitDiff />
      <MergeResolver />
      <ImageView />
    </div>
  )
}

const Divider = () => <span className="mx-1.5 h-[18px] w-px shrink-0 bg-border" />

/** The header's less used buttons, gathered in a menu on narrow windows. */
function MoreMenu() {
  const dark = useTheme((s) => s.theme === 'dark')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton label="More" className="md:hidden">
          <Ellipsis />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuItem onSelect={() => setModal('graph')}>
          <Waypoints />
          Graph
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setModal('settings')}>
          <Settings2 />
          Settings
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={toggleTheme}>
          {dark ? <Sun /> : <Moon />}
          {dark ? 'Light theme' : 'Dark theme'}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface SidePanelProps {
  side: Side
  open: boolean
  /** Laid over the editor instead of beside it, for windows too narrow to fit it. */
  overlay: boolean
  /** The other panel is open over this one, which is out of reach meanwhile. */
  covered: boolean
  /** Called with the pixels the edge facing the editor was dragged by. */
  onResize: (dx: number) => void
  children: ReactNode
}

/**
 * A column beside the editor, or a panel that slides over it. Either way it is
 * the same element, so its content stays mounted and keeps its state, also
 * while it is shut and when the window crosses from one layout to the other.
 */
function SidePanel({ side, open, overlay, covered, onResize, children }: SidePanelProps) {
  const width = useStore((s) => s.layout[side])
  const panel = useRef<HTMLElement>(null)
  /** What had the focus before the panel opened over the editor, to give it back. */
  const opener = useRef<HTMLElement | null>(null)
  const resizer = !overlay && open && <Resizer onResize={onResize} />
  const shut = side === 'left' ? '-100%' : '100%'
  // Opening and closing slide; crossing from one layout to the other snaps,
  // so the panel never shows part of itself on the way. A move snaps when it
  // crosses, and the next opening or closing slides again.
  const [drawn, setDrawn] = useState({ overlay, open, crossing: false })
  if (drawn.overlay !== overlay || drawn.open !== open) {
    setDrawn({ overlay, open, crossing: drawn.overlay !== overlay })
  }
  const { crossing } = drawn

  // Like a dialog: the focus goes into the panel when it opens over the
  // editor, and back where it was when it closes. A layout effect, so that it
  // runs before the message box takes the focus to add a selection.
  useLayoutEffect(() => {
    const element = panel.current!
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!overlay) {
      opener.current = null
    } else if (open) {
      opener.current = focused && !element.contains(focused) ? focused : null
      if (!element.contains(focused)) element.focus({ preventScroll: true })
    } else if (opener.current && (!focused || focused === document.body || element.contains(focused))) {
      opener.current.focus({ preventScroll: true })
      opener.current = null
    }
  }, [overlay, open])

  // Escape closes it wherever the focus is, even on the page itself once what
  // had it is gone. Popups in it, and dialogs opened from it, claim their
  // Escape first by preventing its default.
  useEffect(() => {
    if (!overlay || !open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setDrawer(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [overlay, open])

  return (
    <>
      {overlay && (
        <motion.div
          aria-hidden="true"
          className="fixed inset-0 z-40 bg-overlay"
          // Inherited when open, so a menu that blocks the body blocks this too
          // and the tap that opened it does not land here and close the panel.
          style={{ pointerEvents: open ? undefined : 'none' }}
          initial={false}
          animate={{ opacity: open ? 1 : 0 }}
          transition={smooth}
          onClick={() => setDrawer(null)}
        />
      )}
      {side === 'right' && resizer}
      <motion.aside
        ref={panel}
        tabIndex={-1}
        // Laid over the editor it is a dialog: the rest of the page is inert meanwhile.
        role={overlay && open ? 'dialog' : undefined}
        aria-modal={overlay && open ? true : undefined}
        aria-label={side === 'left' ? 'Explorer' : 'Agent panel'}
        className={cn(
          'shrink-0 overflow-hidden bg-sidebar outline-none',
          overlay && 'fixed inset-y-0 z-40',
          overlay && (side === 'left' ? 'left-0' : 'right-0'),
          overlay && open && 'shadow-xl',
        )}
        initial={false}
        animate={overlay ? { width: 'auto', x: open ? 0 : shut } : { width: open ? 'auto' : 0, x: 0 }}
        transition={crossing ? { duration: 0 } : smooth}
        // React lays out the new layout a frame before Motion moves the panel,
        // so one that crosses shut stays hidden until it opens again.
        style={crossing && !open ? { visibility: 'hidden' } : undefined}
        inert={!open || covered}
      >
        <div
          className={cn(
            'h-full',
            side === 'left' ? 'border-r' : 'border-l',
            // Laid over the editor, the agent panel leaves a strip of it in sight.
            overlay && (side === 'left' ? 'w-[min(320px,85vw)]' : 'w-[min(420px,calc(100vw-24px))]'),
          )}
          style={overlay ? undefined : { width, maxWidth: `${PANEL_SHARE[side] * 100}vw` }}
        >
          {children}
        </div>
      </motion.aside>
      {side === 'left' && resizer}
    </>
  )
}

/** A draggable strip over a panel's edge; reports horizontal movement in pixels. */
function Resizer({ onResize }: { onResize: (dx: number) => void }) {
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) onResize(event.movementX)
  }
  return (
    <div
      className="z-10 -mx-[3px] w-1.5 shrink-0 cursor-col-resize touch-none transition-colors hover:bg-brand/40 active:bg-brand/40"
      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={onPointerMove}
    />
  )
}
