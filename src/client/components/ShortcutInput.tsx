import { RotateCcw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Kbd } from '@/components/ui/kbd'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  captureKeys,
  keysFromEvent,
  keysLabel,
  keysOf,
  setShortcut,
  shortcutProblem,
  shortcuts,
  useShortcutOverrides,
  type ShortcutId,
} from '../shortcuts'
import { showError } from '../store'

function save(id: ShortcutId, keys: Parameters<typeof setShortcut>[1]): void {
  setShortcut(id, keys).catch(showError)
}

/**
 * One shortcut in Settings: a switch to turn it on or off, and its keys, which
 * a click lets the user set by pressing new ones. Escape gives up, and so does
 * leaving the field; keys that cannot be given to it are said why, and the
 * field waits for others.
 */
export function ShortcutInput({ id }: { id: ShortcutId }) {
  const keys = useShortcutOverrides((s) => keysOf(id, s))
  const changed = useShortcutOverrides((s) => Object.hasOwn(s, id) && s[id] !== null)
  const [recording, setRecording] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const { name } = shortcuts[id]

  const stop = () => {
    setRecording(false)
    setProblem(null)
  }

  useEffect(() => {
    if (!recording) return
    return captureKeys((event) => {
      if (event.isComposing) return false
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      if (event.key === 'Escape' && plain) {
        stop()
        return true
      }
      // Tab still moves on, and so leaves the field.
      if (event.key === 'Tab' && plain) return false
      const next = keysFromEvent(event)
      if (!next || event.repeat) return true
      const why = shortcutProblem(id, next, event)
      if (why) {
        setProblem(why)
        return true
      }
      stop()
      save(id, next)
      return true
    })
  }, [recording, id])

  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <span id={`shortcut-${id}`}>{name}</span>
        <span className="flex items-center gap-2">
          {changed && !recording && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Set back to ${keysLabel(shortcuts[id].keys)}`}
              title={`Set back to ${keysLabel(shortcuts[id].keys)}`}
              onClick={() => save(id, undefined)}
              className="text-muted-foreground"
            >
              <RotateCcw />
            </Button>
          )}
          <button
            type="button"
            aria-labelledby={`shortcut-${id}`}
            aria-describedby={problem ? `shortcut-${id}-problem` : undefined}
            disabled={!keys}
            onClick={() => (recording ? stop() : setRecording(true))}
            onBlur={stop}
            // A press of Space being set must not also click the field again.
            onKeyUp={(event) => recording && event.preventDefault()}
            className={cn(
              'flex h-8 min-w-36 items-center justify-center rounded-md border border-input bg-background px-2.5 text-[13px] shadow-xs transition-colors outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-background',
              recording && 'border-ring ring-3 ring-ring/50',
            )}
          >
            {recording ? (
              <span className="text-muted-foreground">Press the keys…</span>
            ) : keys ? (
              <Kbd>{keysLabel(keys)}</Kbd>
            ) : (
              <span className="text-muted-foreground">Off</span>
            )}
          </button>
          <Switch
            aria-label={`${name}: on or off`}
            checked={!!keys}
            onCheckedChange={(on) => {
              stop()
              save(id, on ? undefined : null)
            }}
          />
        </span>
      </div>
      {recording && problem && (
        <p id={`shortcut-${id}-problem`} role="alert" className="text-right text-[13px] text-destructive">
          {problem}
        </p>
      )}
    </div>
  )
}
