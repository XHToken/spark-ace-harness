import test from 'node:test'
import assert from 'node:assert/strict'
import { SparkACEHarness } from '../src/engine/engine.js'
import { emptyTranscript } from '../src/engine/transcript.js'

test('snapshot copies the live turn and retires stale interactions after restart', async () => {
  const live = { ...emptyTranscript(), run: { id: 'r' }, sequence: 3 }
  const engine = Object.create(SparkACEHarness.prototype)
  engine.runs = new Map([['a', { conversation: live }]])
  const captured = await engine.snapshot('a')
  live.interactions.push({ id: 'i', kind: 'permission' })
  assert.equal(captured.interactions.length, 0)
  assert.equal(captured.sequence, 3)
  engine.runs.clear()
  engine.conversations = { pendingWrites: new Map(), get: async () => structuredClone(live) }
  const recovered = await engine.snapshot('a')
  assert.equal(recovered.run, null)
  assert.deepEqual(recovered.interactions, [])
  assert.ok(recovered.error)
})

test('a reconnect merges overlapping snapshots, guards against late responses and never sends', async t => {
  const rpc = []
  const replies = []
  class Events extends EventTarget {
    constructor() { super(); Events.instance = this }
    close() {}
    emit(type, payload) {
      this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(payload) }))
    }
  }
  let close
  t.after(() => close?.())
  const overrides = {
    localStorage: { getItem: () => null }, EventSource: Events,
    addEventListener() {}, removeEventListener() {},
    fetch: async url => {
      const key = url.split('/').at(-1)
      rpc.push(key)
      if (key === 'conversation') return new Promise(resolve => replies.push(snapshot => resolve(Response.json({ result: snapshot }))))
      return Response.json({ result: [] })
    },
  }
  for (const [key, value] of Object.entries(overrides)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key] })
  }
  const { useStore } = await import('../../web/src/store.js')
  const initial = { ...emptyTranscript(), id: 'a', sequence: 0 }
  useStore.setState({ open: { a: initial } })
  close = useStore.getState().connect()
  const stream = Events.instance
  const reopen = () => { stream.emit('error'); stream.emit('connected') }
  const wait = () => new Promise(resolve => setImmediate(resolve))
  stream.emit('connected')
  assert.equal(replies.length, 0)
  reopen()
  reopen()
  const recovered = { ...initial, sequence: 2, messages: [{ id: 'm', role: 'assistant', parts: [{ id: 'p', type: 'text', text: 'AB', revision: 2 }] }] }
  const delta = (sequence, text) => ({ type: 'part.delta', sequence, messageId: 'm', partId: 'p', text, revision: sequence })
  stream.emit('run-events', { conversationId: 'a', events: [delta(2, 'B'), delta(3, 'C')] })
  replies[1](recovered)
  await wait()
  replies[0](initial)
  await wait()
  stream.emit('run-events', { conversationId: 'a', events: [delta(3, 'C')] })
  assert.equal(useStore.getState().open.a.messages[0].parts[0].text, 'ABC')
  assert.equal(useStore.getState().open.a.sequence, 3)
  reopen()
  useStore.setState({ open: {} })
  replies[2](recovered)
  await wait()
  assert.deepEqual(useStore.getState().open, {})
  assert.ok(!rpc.includes('send'))
})
