// Line-based three-way merge for documents edited here while another device
// saved a newer copy. Lines the other device added or changed are wrapped in
// INCOMING_START / INCOMING_END markers so they stand out in the editor; where
// both sides changed the same lines, the local lines stay and the incoming
// version follows them inside the markers.

globalThis.TextareaMerge = (() => {
  const INCOMING_START = '<<<<<<< incoming'
  const INCOMING_END = '>>>>>>> incoming'

  // Above this many cells the line diff gives up on finding common lines in
  // the changed middle and treats it as one replaced block.
  const MAX_DIFF_CELLS = 4_000_000

  // Returns the edits that turn `base` into `other` as hunks:
  // base lines [start, end) are replaced by `lines`.
  function diffLines(base, other) {
    let prefix = 0
    while (prefix < base.length && prefix < other.length && base[prefix] === other[prefix]) prefix++
    let suffix = 0
    while (suffix < base.length - prefix && suffix < other.length - prefix &&
        base[base.length - 1 - suffix] === other[other.length - 1 - suffix]) suffix++

    const a = base.slice(prefix, base.length - suffix)
    const b = other.slice(prefix, other.length - suffix)
    if (!a.length && !b.length) return []
    if (!a.length || !b.length || a.length * b.length > MAX_DIFF_CELLS) {
      return [{start: prefix, end: prefix + a.length, lines: b}]
    }

    // Longest common subsequence table, filled from the end so the walk
    // below can run forward.
    const width = b.length + 1
    const table = new Uint32Array((a.length + 1) * width)
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * width + j] = a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
      }
    }

    const hunks = []
    let hunk = null
    let i = 0
    let j = 0
    const flush = () => {
      if (hunk) hunks.push(hunk)
      hunk = null
    }
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        flush()
        i++
        j++
      } else if (j < b.length &&
          (i === a.length || table[i * width + j + 1] >= table[(i + 1) * width + j])) {
        hunk ??= {start: prefix + i, end: prefix + i, lines: []}
        hunk.lines.push(b[j++])
      } else {
        hunk ??= {start: prefix + i, end: prefix + i, lines: []}
        hunk.end = prefix + ++i
      }
    }
    flush()
    return hunks
  }

  function overlaps(a, b) {
    if (a.start === a.end) return b.start <= a.start && a.start <= b.end
    if (b.start === b.end) return a.start <= b.start && b.start <= a.end
    return a.start < b.end && b.start < a.end
  }

  // Applies one side's hunks to base lines [start, end).
  function applyHunks(base, start, end, hunks) {
    const lines = []
    let at = start
    for (const hunk of hunks) {
      lines.push(...base.slice(at, hunk.start), ...hunk.lines)
      at = hunk.end
    }
    lines.push(...base.slice(at, end))
    return lines
  }

  function sameLines(a, b) {
    return a.length === b.length && a.every((line, index) => line === b[index])
  }

  // Merges `remote` into `local`, both descended from `base`. With no base,
  // every difference is treated as a conflict so nothing local is lost.
  // Returns the merged text, counts of incoming and conflicting blocks, and
  // `mapOffset`, which carries a character offset in `local` to the merged text.
  function mergeText(base, local, remote) {
    const hasBase = typeof base === 'string'
    const localLines = local.split('\n')
    const remoteLines = remote.split('\n')
    const baseLines = hasBase ? base.split('\n') : localLines
    const localHunks = hasBase ? diffLines(baseLines, localLines) : []
    const remoteHunks = diffLines(baseLines, remoteLines)

    // Group hunks from both sides that touch the same base lines.
    const tagged = [
      ...localHunks.map(hunk => ({...hunk, side: 'local'})),
      ...remoteHunks.map(hunk => ({...hunk, side: 'remote'})),
    ].sort((a, b) => a.start - b.start || a.end - b.end)
    const groups = []
    for (const hunk of tagged) {
      const group = groups.at(-1)
      if (group && overlaps(group, hunk)) {
        group.end = Math.max(group.end, hunk.end)
        group[hunk.side].push(hunk)
      } else {
        groups.push({start: hunk.start, end: hunk.end, local: [], remote: [], [hunk.side]: [hunk]})
      }
    }

    const output = []
    // Output line index for each local line, so the caret can follow the merge.
    const lineMap = new Array(localLines.length)
    let localLine = 0
    let baseLine = 0
    let incoming = 0
    let conflicts = 0

    const keepLocal = lines => {
      for (const line of lines) {
        lineMap[localLine++] = output.length
        output.push(line)
      }
    }
    const pushIncoming = lines => {
      output.push(INCOMING_START, ...lines, INCOMING_END)
    }

    for (const group of groups) {
      keepLocal(baseLines.slice(baseLine, group.start))
      const ours = applyHunks(baseLines, group.start, group.end, group.local)
      const theirs = applyHunks(baseLines, group.start, group.end, group.remote)
      if (!group.remote.length || sameLines(ours, theirs)) {
        keepLocal(ours)
      } else if (!group.local.length && hasBase) {
        // Only the other device changed these lines: the local copy of them is
        // dropped, and anything added comes in marked.
        for (let index = 0; index < ours.length; index++) lineMap[localLine++] = output.length
        if (theirs.length) {
          pushIncoming(theirs)
          incoming++
        }
      } else {
        keepLocal(ours)
        pushIncoming(theirs)
        conflicts++
      }
      baseLine = group.end
    }
    keepLocal(baseLines.slice(baseLine))

    const text = output.join('\n')
    const lineStarts = []
    let offset = 0
    for (const line of output) {
      lineStarts.push(offset)
      offset += line.length + 1
    }

    function mapOffset(localOffset) {
      let line = 0
      let start = 0
      while (line < localLines.length - 1 && start + localLines[line].length < localOffset) {
        start += localLines[line].length + 1
        line++
      }
      const column = localOffset - start
      const target = lineMap[line]
      if (target === undefined || target >= output.length) return text.length
      return Math.min(lineStarts[target] + Math.min(column, output[target].length), text.length)
    }

    return {text, incoming, conflicts, mapOffset}
  }

  // Finds [start, end) character spans of each marked incoming block,
  // markers included, and of the marker lines alone.
  function findIncomingBlocks(text) {
    const blocks = []
    const markers = []
    let open = null
    let offset = 0
    for (const line of text.split('\n')) {
      const end = offset + line.length
      if (line === INCOMING_START) {
        open = [offset, end]
      } else if (line === INCOMING_END && open) {
        blocks.push([open[0], end])
        markers.push(open, [offset, end])
        open = null
      }
      offset = end + 1
    }
    return {blocks, markers}
  }

  return {INCOMING_START, INCOMING_END, diffLines, findIncomingBlocks, mergeText}
})()
