import assert from 'node:assert/strict'
import './merge.js'

const {INCOMING_START: START, INCOMING_END: END, findIncomingBlocks, mergeText} = globalThis.TextareaMerge
const lines = (...values) => values.join('\n')

// Edits on different lines merge, and the incoming line is marked.
{
  const base = lines('one', 'two', 'three', 'four', 'five')
  const local = lines('one', 'TWO', 'three', 'four', 'five')
  const remote = lines('one', 'two', 'three', 'four', 'FIVE')
  const result = mergeText(base, local, remote)
  assert.equal(result.text, lines('one', 'TWO', 'three', 'four', START, 'FIVE', END))
  assert.equal(result.incoming, 1)
  assert.equal(result.conflicts, 0)
}

// A remote deletion is applied without markers.
{
  const base = lines('one', 'two', 'three', 'four')
  const result = mergeText(base, lines('ONE', 'two', 'three', 'four'), lines('one', 'two', 'four'))
  assert.equal(result.text, lines('ONE', 'two', 'four'))
  assert.equal(result.incoming, 0)
  assert.equal(result.conflicts, 0)
}

// Both sides changing the same line keeps the local line and marks the remote one.
{
  const base = lines('a', 'b', 'c')
  const result = mergeText(base, lines('a', 'local b', 'c'), lines('a', 'remote b', 'c'))
  assert.equal(result.text, lines('a', 'local b', START, 'remote b', END, 'c'))
  assert.equal(result.conflicts, 1)
}

// Identical edits on both sides are not a conflict.
{
  const base = lines('a', 'b')
  const result = mergeText(base, lines('a', 'same'), lines('a', 'same'))
  assert.equal(result.text, lines('a', 'same'))
  assert.equal(result.incoming + result.conflicts, 0)
}

// No remote change leaves the local text alone.
{
  const result = mergeText('x\ny', 'x\ny\nz', 'x\ny')
  assert.equal(result.text, 'x\ny\nz')
}

// Without a base, nothing local is dropped.
{
  const result = mergeText(null, lines('a', 'mine', 'c'), lines('a', 'theirs', 'c', 'd'))
  assert.equal(result.text, lines('a', 'mine', START, 'theirs', END, 'c', START, 'd', END))
  assert.equal(result.conflicts, 2)
}

// The caret follows its line past incoming blocks above it.
{
  const base = lines('top', 'middle', 'bottom')
  const local = lines('top', 'middle!', 'bottom')
  const remote = lines('new', 'top', 'middle', 'bottom')
  const result = mergeText(base, local, remote)
  assert.equal(result.text, lines(START, 'new', END, 'top', 'middle!', 'bottom'))
  const caret = local.indexOf('!') + 1
  assert.equal(result.mapOffset(caret), result.text.indexOf('!') + 1)
  assert.equal(result.mapOffset(local.length), result.text.length)
}

// Incoming blocks are found for highlighting.
{
  const text = lines('a', START, 'b', END, 'c')
  const {blocks, markers} = findIncomingBlocks(text)
  assert.deepEqual(blocks, [[2, text.lastIndexOf('\nc')]])
  assert.equal(markers.length, 2)
  assert.equal(text.slice(...markers[0]), START)
  assert.equal(text.slice(...markers[1]), END)
}

// Large edits stay fast and correct.
{
  const base = Array.from({length: 3000}, (_, index) => `line ${index}`)
  const local = base.slice()
  local[10] = 'local edit'
  const remote = base.slice()
  remote[2500] = 'remote edit'
  const result = mergeText(base.join('\n'), local.join('\n'), remote.join('\n'))
  assert.ok(result.text.includes(`local edit`))
  assert.ok(result.text.includes(`${START}\nremote edit\n${END}`))
  assert.ok(!result.text.includes('line 2500'))
}

console.log('merge tests passed')
