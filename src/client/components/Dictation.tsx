import { Check, CircleAlert, LoaderCircle, Mic, Pause, Play, RotateCcw, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { AGENT_OVERLAY, useMediaQuery } from '@/lib/layout'
import { quick, smooth } from '@/lib/motion'
import { cn } from '@/lib/utils'
import {
  dictationLevel,
  discardDictation,
  pauseDictation,
  resumeDictation,
  retryDictation,
  startDictation,
  stopDictation,
  toggleDictation,
  useDictation,
  type DictationTarget,
} from '../dictation'
import { useAriaShortcut, useShortcut, useShortcutLabel } from '../shortcuts'
import { useStore } from '../store'

// One microphone, in two places: in a corner of the editor for the note, and
// beside Send for the agent's message box. At rest it is a round button; a
// recording turns it into a capsule with the same controls in both places.

/** A key and a model for transcription are set. */
export function useDictationConfigured(): boolean {
  return useStore((s) => !!s.transcription?.configured && !!s.transcription.model)
}

/** Whether the agent panel is on screen, beside the editor or over it. */
function useAgentShown(): boolean {
  const overlay = useMediaQuery(AGENT_OVERLAY)
  return useStore((s) => (overlay ? s.drawer === 'agent' : s.layout.showRight))
}

/** Whether the dictation under way, if any, shows itself in this place. */
export function useDictationHere(target: DictationTarget): boolean {
  return useDictation((s) => s.status !== 'idle' && s.target === target)
}

/**
 * The editor's microphone, in its bottom corner while a note is open. It also
 * shows a dictation for the agent's message box while the agent panel is
 * closed, so that a recording is never out of sight until it is delivered or
 * discarded.
 */
export function NoteDictation() {
  const configured = useDictationConfigured()
  const hasNote = useStore((s) => s.active !== null)
  const status = useDictation((s) => s.status)
  const target = useDictation((s) => s.target)
  const agentShown = useAgentShown()

  // Leaving the vault throws the recording away with the editor.
  useEffect(() => () => discardDictation(), [])

  // Wherever the focus is: into the message box if it has it, into the note otherwise.
  useShortcut('dictate', toggleDictation, { enabled: configured || status !== 'idle' })

  const active = status !== 'idle' && (target === 'note' || !agentShown)
  const shown = active || (configured && hasNote)

  return (
    <AnimatePresence>
      {shown && (
        <motion.div
          key="dictation"
          role="toolbar"
          aria-label="Dictation"
          layout
          className={cn(
            'absolute right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 flex h-12 max-w-[calc(100%-2rem)] items-center rounded-full border bg-popover/95 text-popover-foreground shadow-lg backdrop-blur-sm',
            active ? 'p-1.5' : 'p-0.5',
          )}
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          transition={smooth}
          style={{ borderRadius: 999 }}
        >
          <Morph id={active ? 'capsule' : 'mic'}>
            {active ? (
              <Capsule place="note" />
            ) : (
              <MicButton
                onStart={() => void startDictation('note')}
                // One dictation at a time: the one for the message box is shown there.
                busy={status !== 'idle'}
                className="size-11"
              />
            )}
          </Morph>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** The microphone beside Send. While it records, the message box's bottom row is the capsule. */
export function ComposerMic({ disabled }: { disabled: boolean }) {
  const configured = useDictationConfigured()
  const busy = useDictation((s) => s.status !== 'idle')
  if (!configured) return null
  return (
    <MicButton
      onStart={() => void startDictation('composer')}
      busy={busy}
      disabled={disabled}
      className="size-8 text-muted-foreground"
    />
  )
}

/** The capsule in the message box, in place of its bottom row. */
export function ComposerDictation() {
  return (
    <Morph id="capsule" className="min-w-0 flex-1 rounded-full bg-muted p-0.5">
      <Capsule place="composer" />
    </Morph>
  )
}

/** Fades one look into the other as the button grows into the capsule. */
function Morph({ id, className, children }: { id: string; className?: string; children: ReactNode }) {
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.div
        key={id}
        layout="position"
        className={cn('flex min-w-0 items-center', className)}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={quick}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  )
}

interface MicButtonProps {
  onStart: () => void
  /** Another dictation is under way. */
  busy: boolean
  disabled?: boolean
  className?: string
}

function MicButton({ onStart, busy, disabled, className }: MicButtonProps) {
  const keys = useShortcutLabel('dictate')
  const aria = useAriaShortcut('dictate')
  const label = busy ? 'A dictation is under way' : 'Dictate'
  return (
    <Button
      type="button"
      variant="ghost"
      aria-label="Dictate"
      aria-keyshortcuts={aria}
      title={busy || !keys ? label : `${label} (${keys})`}
      disabled={disabled || busy}
      onClick={onStart}
      // A click keeps the focus where it was: the text goes where the cursor is.
      onMouseDown={(event) => event.preventDefault()}
      className={cn('shrink-0 rounded-full p-0', className)}
    >
      <Mic />
    </Button>
  )
}

/** Where the capsule sits: the floating one in the editor, or the message box's bottom row. */
type Place = 'note' | 'composer'

function Capsule({ place }: { place: Place }) {
  const status = useDictation((s) => s.status)
  const elapsed = useDictation((s) => s.elapsed)
  const error = useDictation((s) => s.error)
  const inBox = place === 'composer'
  const keys = useShortcutLabel('dictate')
  const aria = useAriaShortcut('dictate')
  const discard = <Action label="Discard" icon={<X />} onClick={discardDictation} />

  if (status === 'starting' || status === 'transcribing') {
    return (
      <>
        <span role="status" className="flex min-w-0 flex-1 items-center gap-2 px-2.5 text-[13px] text-muted-foreground">
          <LoaderCircle className="size-4 shrink-0 animate-spin" />
          <span className="truncate">{status === 'starting' ? 'Opening the microphone…' : 'Transcribing…'}</span>
        </span>
        {discard}
      </>
    )
  }

  if (status === 'failed') {
    return (
      <>
        <span
          role="alert"
          title={error ?? undefined}
          className={cn(
            'flex min-w-0 flex-1 items-center gap-2 px-2.5 text-[13px] text-destructive',
            !inBox && 'max-w-80',
          )}
        >
          <CircleAlert className="size-4 shrink-0" />
          <span className="truncate">{error}</span>
        </span>
        <Action label="Retry" icon={<RotateCcw />} onClick={() => void retryDictation()} labelled />
        {discard}
      </>
    )
  }

  const paused = status === 'paused'
  return (
    <>
      <span className={cn('flex min-w-0 items-center gap-2.5 pr-1 pl-2.5', inBox && 'flex-1')}>
        <RecordingDot paused={paused} />
        <Waveform paused={paused} className={inBox ? 'flex-1' : 'w-28 @lg:w-36'} />
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{clock(elapsed)}</span>
        <span role="status" className="sr-only">
          {paused ? 'Paused' : 'Recording'}
        </span>
      </span>
      {paused ? (
        <Action label="Resume" icon={<Play />} onClick={resumeDictation} />
      ) : (
        <Action label="Pause" icon={<Pause />} onClick={pauseDictation} />
      )}
      {discard}
      <Action
        label="Insert"
        title={keys ? `Transcribe and insert (${keys})` : 'Transcribe and insert'}
        icon={<Check strokeWidth={2.6} />}
        onClick={() => void stopDictation()}
        primary
        // In the message box there is room for its name, and it tells it apart from Send.
        labelled={inBox}
        ariaKeys={aria}
      />
    </>
  )
}

interface ActionProps {
  label: string
  /** The tooltip, if other than the label. */
  title?: string
  icon: ReactNode
  onClick: () => void
  primary?: boolean
  /** Shows the label beside the icon. */
  labelled?: boolean
  /** The shortcut that does the same, as `aria-keyshortcuts` wants it. */
  ariaKeys?: string
}

function Action({ label, title, icon, onClick, primary, labelled, ariaKeys }: ActionProps) {
  return (
    <Button
      type="button"
      variant={primary ? 'default' : 'ghost'}
      aria-label={label}
      aria-keyshortcuts={ariaKeys}
      title={title ?? label}
      onClick={onClick}
      onMouseDown={(event) => event.preventDefault()}
      className={cn(
        'h-9 shrink-0 rounded-full',
        labelled ? 'px-3.5' : 'w-9 px-0',
        !primary && 'text-muted-foreground',
      )}
    >
      {icon}
      {labelled && <span>{label}</span>}
    </Button>
  )
}

/** Red and beating while recording; still and grey while paused, or for anyone who prefers less motion. */
function RecordingDot({ paused }: { paused: boolean }) {
  const reduced = useReducedMotion()
  return (
    <span className="relative flex size-2.5 shrink-0" aria-hidden>
      {!paused && !reduced && (
        <span className="absolute inset-0 animate-ping rounded-full bg-destructive opacity-60 [animation-duration:1.6s]" />
      )}
      <span
        className={cn(
          'relative size-2.5 rounded-full transition-colors',
          paused ? 'bg-muted-foreground' : 'bg-destructive',
        )}
      />
    </span>
  )
}

const BARS = 40
const SAMPLE_MS = 80
/** The height of a bar in silence, as a share of the full one. */
const MIN_BAR = 0.12

/**
 * The microphone's loudness over the last few seconds, as a row of bars that
 * moves left; as many show as fit. Drawn outside React, straight on the bars,
 * as it changes many times a second. Left out for anyone who prefers less motion.
 */
function Waveform({ paused, className }: { paused: boolean; className?: string }) {
  const reduced = useReducedMotion()
  const row = useRef<HTMLSpanElement>(null)
  const levels = useRef<number[]>(Array(BARS).fill(0))

  useEffect(() => {
    if (reduced || paused) return
    let frame = 0
    let last = 0
    const draw = (time: number) => {
      frame = requestAnimationFrame(draw)
      if (time - last < SAMPLE_MS) return
      last = time
      const level = dictationLevel()
      if (level === null) return
      // Speech is quiet in RMS terms: the square root spreads it over the height.
      levels.current = [...levels.current.slice(1), Math.min(1, Math.sqrt(level) * 1.8)]
      const bars = row.current?.children ?? []
      for (let i = 0; i < bars.length; i++) {
        ;(bars[i] as HTMLElement).style.transform = `scaleY(${Math.max(MIN_BAR, levels.current[i]!)})`
      }
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [reduced, paused])

  if (reduced) return null
  return (
    // Newest on the right: the row is cut on the left when it does not all fit.
    <span
      ref={row}
      aria-hidden
      className={cn('flex h-6 min-w-0 items-center justify-end gap-[3px] overflow-hidden', className)}
    >
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          className={cn(
            'h-full w-[3px] shrink-0 origin-center rounded-full transition-[transform,background-color] duration-100 ease-linear',
            paused ? 'bg-muted-foreground/50' : 'bg-brand',
          )}
          // Only where it starts: from then on the effect sets it, and React leaves it alone.
          style={{ transform: `scaleY(${MIN_BAR})` }}
        />
      ))}
    </span>
  )
}

/** Seconds as `m:ss`, or `h:mm:ss` past an hour. */
function clock(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = String(seconds % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}
