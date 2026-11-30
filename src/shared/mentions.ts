// @-mentions in the message box. The text decides what is attached: a note
// stays attached while its `@label` is in the message, and goes once it is not.

import { noteName } from './links'
import type { Entry } from './types'

/**
 * What a mention of `path` writes after the `@`: the note or folder's name,
 * or its path when another entry has the same name.
 */
export function mentionLabel(path: string, entries: readonly Entry[]): string {
  const name = noteName(path)
  const shared = entries.some(
    (entry) => entry.type !== 'asset' && entry.path !== path && noteName(entry.path).toLowerCase() === name.toLowerCase(),
  )
  return shared ? path.replace(/\.md$/i, '') : name
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `@label` as a whole token: after a space, an opening bracket or quote, or the start; before a space, punctuation, a closing bracket or quote, or the end. */
const token = (label: string) =>
  new RegExp(`(^|[\\s(\\["'\u201c\u2018])@${escape(label)}(?=$|[\\s.,;:!?)\\]"'\u201d\u2019])`, 'g')

/**
 * Where the first `@label` is in the text, as the offset of its `@`. Labels may
 * contain spaces, so `@Plan` also looks like the start of `@Plan B`; `others`
 * are the labels of the other attached notes, and a longer one of them
 * written at the same place owns the mention. Without them the text alone
 * cannot tell the two apart, and the shorter label counts.
 */
function findMention(text: string, label: string, others: readonly string[]): number {
  const longer = others.filter((other) => other.length > label.length && other.startsWith(label))
  for (const match of text.matchAll(token(label))) {
    const at = match.index + match[1]!.length
    if (!longer.some((other) => hasAt(text, at, other))) return at
  }
  return -1
}

/** Whether `@other` is written as a whole token with its `@` at `at`. */
function hasAt(text: string, at: number, other: string): boolean {
  return [...text.matchAll(token(other))].some((match) => match.index + match[1]!.length === at)
}

export function hasMention(text: string, label: string, others: readonly string[] = []): boolean {
  return findMention(text, label, others) >= 0
}

/** Removes the first `@label` from the text, with the space that follows it. */
export function removeMention(text: string, label: string, others: readonly string[] = []): string {
  const start = findMention(text, label, others)
  if (start < 0) return text
  let end = start + 1 + label.length
  if (text[end] === ' ') end++
  return text.slice(0, start) + text.slice(end)
}

/** Drops the attachments whose mention is no longer in the text; others stay. */
export function pruneMentions<T extends { mention?: string }>(text: string, refs: readonly T[]): readonly T[] {
  const labels = refs.flatMap((ref) => (ref.mention === undefined ? [] : [ref.mention]))
  const kept = refs.filter((ref) => ref.mention === undefined || hasMention(text, ref.mention, labels))
  return kept.length === refs.length ? refs : kept
}

/**
 * Entries matching what was typed after `@`: names that start with it first,
 * then names that contain it, then paths that contain it. Notes come before
 * folders within each group; images are left out.
 */
export function rankMentions(entries: readonly Entry[], query: string, limit = 8): Entry[] {
  const q = query.toLowerCase()
  const rank = (entry: Entry) => {
    if (entry.type === 'asset') return -1
    const name = noteName(entry.path).toLowerCase()
    const group = name.startsWith(q) ? 0 : name.includes(q) ? 1 : entry.path.toLowerCase().includes(q) ? 2 : -1
    return group < 0 ? -1 : group * 2 + (entry.type === 'dir' ? 1 : 0)
  }
  return entries
    .map((entry) => ({ entry, rank: rank(entry) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.entry.path.length - b.entry.path.length)
    .slice(0, limit)
    .map(({ entry }) => entry)
}
