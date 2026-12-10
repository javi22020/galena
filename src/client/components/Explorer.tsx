import { ChevronRight, File, FileImage } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import {
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type Ref,
} from 'react'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { collapse, enter, stagger } from '@/lib/motion'
import { mac } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { noteName, parentOf } from '../../shared/links'
import type { Entry, NewEntryType } from '../../shared/types'
import { range, topmost } from '../explorer-selection'
import { ancestors, createEntry, movePath, openNote, removePath, showError, showImage, useStore } from '../store'
import { ConfirmDialog, type Confirmation } from './ConfirmDialog'

/** What deleting an entry of each type moves to the trash. */
const DELETED: Record<Entry['type'], string> = {
  dir: 'folder and everything in it are',
  file: 'note is',
  asset: 'image is',
}

interface Node {
  entry: Entry
  name: string
  children: Node[]
}

/** What the inline text field is for: a new entry inside `parent`, or a rename. */
type Draft = { parent: string; type: NewEntryType } | { rename: Entry }

const indent = (depth: number) => ({ paddingLeft: 8 + depth * 16 })

/** What the sidebar's own buttons can ask of the tree. */
export interface ExplorerHandle {
  /** Starts naming a new note or folder at the vault root. */
  create(type: NewEntryType): void
}

/**
 * Folder and note tree with create, rename, move (drag and drop) and delete.
 * Images are listed too, but not renamed or moved: nothing would update the
 * links to them.
 */
export function Explorer({ ref }: { ref?: Ref<ExplorerHandle> }) {
  const entries = useStore((s) => s.entries)
  const activePath = useStore((s) => s.tabs.find((t) => t.id === s.active)?.path)
  // Starts with the note being edited visible in the tree.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(activePath ? ancestors(activePath) : []))
  const [draft, setDraft] = useState<Draft | null>(null)
  /** The entry the context menu is for; null is the empty area (the vault root). */
  const [target, setTarget] = useState<Entry | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  /** Where a Shift+click range starts from. */
  const [anchor, setAnchor] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const tree = useMemo(() => buildTree(entries), [entries])

  const expand = (paths: string[]) => setExpanded((current) => new Set([...current, ...paths]))
  const toggle = (path: string) => setExpanded((current) => toggled(current, path))
  const selectOnly = (path: string | null) => {
    setSelected(new Set(path === null ? [] : [path]))
    setAnchor(path)
  }

  // Keep the note being edited visible in the tree when it changes.
  const [shownPath, setShownPath] = useState(activePath)
  if (activePath !== shownPath) {
    setShownPath(activePath)
    if (activePath) expand(ancestors(activePath))
  }

  // Keep the selection to entries that still exist.
  const [selectedIn, setSelectedIn] = useState(entries)
  if (entries !== selectedIn) {
    setSelectedIn(entries)
    const paths = new Set(entries.map((entry) => entry.path))
    setSelected((current) => new Set([...current].filter((path) => paths.has(path))))
    setAnchor((current) => (current !== null && paths.has(current) ? current : null))
  }

  const startCreate = (parent: string, type: NewEntryType) => {
    if (parent) expand([...ancestors(parent), parent])
    setDraft({ parent, type })
  }

  useImperativeHandle(ref, () => ({ create: (type) => startCreate('', type) }))

  /** Resolves to false when the field should stay open, with what was typed, so the name can be fixed. */
  const commit = async (name: string): Promise<boolean> => {
    const current = draft
    name = name.trim()
    if (!current || !name) {
      setDraft(null)
      return true
    }
    try {
      if ('rename' in current) {
        const { path, type } = current.rename
        await movePath(path, join(parentOf(path), type === 'file' ? `${name}.md` : name))
      } else {
        const file = current.type === 'file'
        await createEntry(join(current.parent, file ? `${name}.md` : name), current.type)
      }
    } catch (error) {
      showError(error)
      nameInput.current?.focus()
      return false
    }
    setDraft((now) => (now === current ? null : now))
    return true
  }

  const remove = (paths: Iterable<string>) => {
    // What is inside a folder goes along with it.
    const top = new Set(topmost(paths))
    const removed = entries.filter((entry) => top.has(entry.path))
    const [entry] = removed
    if (removed.length > 1) {
      setConfirmation({
        title: `Delete ${removed.length} items?`,
        description: removed.some(({ type }) => type === 'dir')
          ? 'The selected items and everything in the selected folders are moved to .galena/trash.'
          : 'The selected items are moved to .galena/trash.',
        action: 'Delete',
        run: () => void inTurn(removed.map(({ path }) => path), removePath),
      })
    } else if (entry) {
      setConfirmation({
        title: `Delete "${noteName(entry.path)}"?`,
        description: `The ${DELETED[entry.type]} moved to .galena/trash.`,
        action: 'Delete',
        run: () => void removePath(entry.path).catch(showError),
      })
    }
  }

  const onDrop = (event: DragEvent, folder: string) => {
    event.preventDefault()
    event.stopPropagation()
    const from = event.dataTransfer.getData('text/galena-path')
    if (!from) return
    // A selected row takes the rest of the selection along, except images, which are not moved.
    const moved = selected.has(from)
      ? topmost(selected).filter((path) => entries.find((entry) => entry.path === path)?.type !== 'asset')
      : [from]
    // A folder cannot be moved into itself, so a drop on one of them moves nothing.
    if (moved.some((path) => folder === path || folder.startsWith(`${path}/`))) return
    void inTurn(moved, (path) => movePath(path, join(folder, path.slice(path.lastIndexOf('/') + 1))))
  }

  const onRowClick = (event: MouseEvent, { path, type }: Entry) => {
    // On a Mac that is the context menu.
    if (mac && event.ctrlKey) return
    if (event.shiftKey) {
      setSelected(new Set(range(visiblePaths(tree, expanded), anchor, path)))
    } else if (mac ? event.metaKey : event.ctrlKey) {
      setSelected((current) => toggled(current, path))
      setAnchor(path)
    } else {
      selectOnly(path)
      if (type === 'dir') toggle(path)
      else if (type === 'asset') showImage(path)
      else openNote(path)
    }
  }

  // Runs before the menu opens, so its items act on the row under the pointer,
  // or on the whole selection when that row is in it.
  const onContextMenu = (event: MouseEvent) => {
    const path = (event.target as Element).closest<HTMLElement>('[data-path]')?.dataset.path
    const clicked = entries.find((entry) => entry.path === path) ?? null
    setTarget(clicked)
    if (!clicked || !selected.has(clicked.path)) selectOnly(clicked?.path ?? null)
  }

  const renderDraft = (depth: number) => (
    <NameInput
      ref={nameInput}
      depth={depth}
      dir={(draft && 'rename' in draft ? draft.rename.type : draft?.type) === 'dir'}
      initial={draft && 'rename' in draft ? noteName(draft.rename.path) : ''}
      onDone={commit}
    />
  )

  const renderNodes = (nodes: Node[], parent: string, depth: number) => (
    <>
      {draft && 'parent' in draft && draft.parent === parent && renderDraft(depth)}
      {nodes.map(({ entry, name, children }) => {
        const { path, type } = entry
        if (draft && 'rename' in draft && draft.rename.path === path) {
          return <div key={path}>{renderDraft(depth)}</div>
        }
        const dir = type === 'dir'
        const asset = type === 'asset'
        const open = expanded.has(path)
        const active = path === activePath
        const chosen = selected.has(path)
        return (
          <motion.div key={path} variants={enter}>
            <div
              data-path={path}
              className={cn(
                'flex h-[30px] cursor-pointer items-center gap-2 rounded-sm pr-2 transition-colors',
                !chosen && 'hover:bg-accent',
                chosen ? 'bg-foreground/10' : active ? 'bg-accent' : !dir && 'text-muted-foreground',
                (active || dir) && 'font-medium',
              )}
              style={indent(depth)}
              draggable={!asset}
              onDragStart={(e) => e.dataTransfer.setData('text/galena-path', path)}
              onDragOver={dir ? (e) => e.preventDefault() : undefined}
              onDrop={dir ? (e) => onDrop(e, path) : undefined}
              onClick={(e) => onRowClick(e, entry)}
            >
              {dir ? (
                <ChevronRight
                  className={cn(
                    'size-3.5 shrink-0 text-muted-foreground transition-transform duration-300 ease-out-expo',
                    open && 'rotate-90',
                  )}
                />
              ) : asset ? (
                <FileImage className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <File className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="flex-1 truncate">{name}</span>
            </div>
            <AnimatePresence initial={false}>
              {dir && open && (
                <motion.div {...collapse} className="overflow-hidden">
                  {renderNodes(children, path, depth + 1)}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )
      })}
    </>
  )

  const folder = target ? (target.type === 'dir' ? target.path : parentOf(target.path)) : ''
  const many = selected.size > 1

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <motion.nav
            className="-mx-1 flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-1 text-[13px]"
            tabIndex={0}
            variants={stagger()}
            initial="hidden"
            animate="show"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => onDrop(e, '')}
            onContextMenu={onContextMenu}
            // Rows are inside: only a click on the empty area reaches the tree itself.
            onClick={(e) => {
              if (e.target === e.currentTarget) selectOnly(null)
            }}
            onKeyDown={(e) => {
              // Not while naming an entry, whose field is inside.
              if (e.target !== e.currentTarget) return
              if (e.key === 'Delete' || (mac && e.metaKey && e.key === 'Backspace')) remove(selected)
            }}
          >
            {renderNodes(tree, '', 0)}
            {!entries.length && !draft && (
              <p className="p-3 text-center text-muted-foreground">This vault has no notes yet.</p>
            )}
          </motion.nav>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="w-40"
          // A closing menu hands the focus back to where it was; the name field
          // that one of its items has just opened needs it instead.
          onCloseAutoFocus={(event) => {
            if (!nameInput.current) return
            event.preventDefault()
            nameInput.current.focus()
          }}
        >
          <ContextMenuItem onSelect={() => startCreate(folder, 'file')}>New note</ContextMenuItem>
          <ContextMenuItem onSelect={() => startCreate(folder, 'dir')}>New folder</ContextMenuItem>
          {target && (
            <>
              <ContextMenuSeparator />
              {!many && target.type !== 'asset' && (
                <ContextMenuItem onSelect={() => setDraft({ rename: target })}>Rename</ContextMenuItem>
              )}
              <ContextMenuItem variant="destructive" onSelect={() => remove(many ? selected : [target.path])}>
                Delete
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>

      <ConfirmDialog request={confirmation} onClose={() => setConfirmation(null)} />
    </>
  )
}

interface NameInputProps {
  ref: Ref<HTMLInputElement>
  depth: number
  /** Shows a folder's icon in front instead of a note's. */
  dir: boolean
  initial: string
  /** Called with the typed name, or with an empty string when cancelled; resolves to false to keep the field open. */
  onDone: (name: string) => Promise<boolean>
}

function NameInput({ ref, depth, dir, initial, onDone }: NameInputProps) {
  // Escape removes the field, which may still fire a blur afterwards.
  const done = useRef(false)
  const finish = (name: string) => {
    if (done.current) return
    done.current = true
    void onDone(name).then((closed) => {
      if (!closed) done.current = false
    })
  }
  return (
    <div className="flex h-[30px] items-center gap-2 pr-1" style={indent(depth)}>
      {dir ? (
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        <File className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      {/* Pulled left by its border and padding, so the name stays where the row shows it. */}
      <input
        ref={ref}
        autoFocus
        defaultValue={initial}
        placeholder="Name"
        spellCheck={false}
        className="-ml-[5px] h-6 min-w-0 flex-1 rounded-sm border border-input bg-background px-1 outline-none placeholder:text-muted-foreground"
        onFocus={(e) => e.target.select()}
        onBlur={(e) => finish(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            // Only the renaming stops, not the explorer laid over the editor.
            e.preventDefault()
            finish('')
          }
        }}
      />
    </div>
  )
}

const join = (folder: string, name: string) => (folder ? `${folder}/${name}` : name)

/** `set` with `path` added, or taken out if it was in it. */
function toggled(set: ReadonlySet<string>, path: string): Set<string> {
  const next = new Set(set)
  if (!next.delete(path)) next.add(path)
  return next
}

/** Runs `step` on each path, one after another, reporting each failure. */
async function inTurn(paths: string[], step: (path: string) => Promise<void>) {
  for (const path of paths) await step(path).catch(showError)
}

/** The paths of the rows on screen, in order: what is in a closed folder is not. */
function visiblePaths(nodes: Node[], expanded: ReadonlySet<string>): string[] {
  return nodes.flatMap(({ entry, children }) => [
    entry.path,
    ...(expanded.has(entry.path) ? visiblePaths(children, expanded) : []),
  ])
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** Nests the flat entry list (parents always come before their children). */
function buildTree(entries: Entry[]): Node[] {
  const root: Node[] = []
  const folders = new Map<string, Node[]>([['', root]])
  for (const entry of entries) {
    const node: Node = { entry, name: noteName(entry.path), children: [] }
    folders.get(parentOf(entry.path))?.push(node)
    if (entry.type === 'dir') folders.set(entry.path, node.children)
  }
  // Folders first, then by name.
  for (const nodes of folders.values()) {
    nodes.sort(
      (a, b) =>
        Number(a.entry.type !== 'dir') - Number(b.entry.type !== 'dir') ||
        collator.compare(a.name, b.name),
    )
  }
  return root
}
