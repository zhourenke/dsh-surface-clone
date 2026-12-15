import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { KNOWN_SESSION_EVENT_TYPES, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { PersistedSessionDataService } from '@deepseek-ai/dsh-session-data-persisted'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionStore, foldSurface } from '@deepseek-ai/dsh-session-store'

import {
  SurfaceCloneError,
  apply,
  assertAttachments,
  attachExistingClone,
  createSurfaceClone,
  inject,
  inspectSessionLog,
  name,
  planSurfaceClone,
  preflightPlan,
  snapshotLiveSource,
} from '../lib/index.js'

/**
 * A host slice holding only what a detached Session needs: the Session Store's
 * kernel states over in-memory Session data. No storage is opened, so every
 * fixture and every read-back proves what the log alone derives.
 */
const HOST = new Context()
await Promise.all([HOST.plugin(SessionStore), HOST.plugin(PersistedSessionDataService)])

/**
 * Construct the detached Session the host would build over one complete log.
 * @param header - complete session header.
 * @param events - contiguous log from seq 0.
 * @param inheritedEventCount - fork-inherited prefix length.
 * @returns the detached Session.
 */
const inspect = (header, events, inheritedEventCount = 0) =>
  inspectSessionLog(HOST.sessionData, header, events, inheritedEventCount)
const detachedSession = inspect

const CWD = 'C:/tmp/surface-clone-workspace'
const TOOLS = [{ name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }]
const TOOL_OTHER = { name: 'other', description: 'another tool', parameters: { type: 'object', properties: {} } }

/** Deterministic clock and per-fixture event builder. */
function fixture() {
  const events = []
  const base = 1_700_000_000_000
  return {
    events,
    add(type, data, extra = {}) {
      const event = { type, seq: SessionSeq(events.length), time: base + events.length, data, ...extra }
      events.push(event)
      return event
    },
    header(id) {
      return {
        version: 4,
        id: SessionId(id),
        createdAt: base,
        cwd: CWD,
        isSeeded: false,
        delegationDepth: 0,
        agentPreset: 'solo',
      }
    },
  }
}

const SYSTEM = {
  id: 'msg-system',
  role: 'system',
  content: [{ type: 'text', text: 'SYSTEM PROMPT' }],
  source: { kind: 'system-prompt' },
}
const USER1 = { id: 'msg-user-1', role: 'user', content: [{ type: 'text', text: 'first request' }], source: { kind: 'user' } }
const USER2 = { id: 'msg-user-2', role: 'user', content: [{ type: 'text', text: 'second request' }], source: { kind: 'user' } }
const ASSISTANT1 = {
  id: 'msg-assistant-1',
  role: 'assistant',
  source: { kind: 'model', provider: 'provider-a', model: 'model-a' },
  content: [
    { type: 'text', text: 'I will read the file.' },
    { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' },
  ],
}
const ASSISTANT2 = {
  id: 'msg-assistant-2',
  role: 'assistant',
  source: { kind: 'model', provider: 'provider-a', model: 'model-a' },
  content: [{ type: 'text', text: 'finished' }],
}
/** A second assistant turn used when a fixture needs two consecutive replies. */
const ASSISTANT_B = {
  id: 'msg-assistant-b',
  role: 'assistant',
  source: { kind: 'model', provider: 'provider-a', model: 'model-a' },
  content: [{ type: 'text', text: 'acknowledged' }],
}
const RESULT_TEXT = '摘要：文件包含中文和多字节字符。'.repeat(4096)
const TOOL_RESULT = {
  id: 'msg-tool-1',
  role: 'tool',
  source: { kind: 'tool', callId: 'call-1' },
  toolCallId: 'call-1',
  content: [{ type: 'text', text: RESULT_TEXT }],
}

/** Two settled turns with one native tool call and a large multibyte result. */
function basicSource(id = 'session-source') {
  const f = fixture()
  f.add('permission/preset', { preset: 'danger-full-access' })
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/attempt', { turn: 1, step: 1, stream: [] })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT1, stream: [] }, { surfaceOp: 'append' })
  f.add('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
  f.add('tool/result', { turn: 1, step: 1, message: TOOL_RESULT }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.add('turn/start', { turn: 2 })
  f.add('step/start', { turn: 2, step: 1 })
  f.add('user/message', USER2, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 2, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 2, step: 1 })
  f.add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  const header = f.header(id)
  const session = detachedSession(header, f.events)
  return { id: header.id, header, events: f.events, messages: session.deriveMessages() }
}

function planOf(source, title = undefined) {
  return planSurfaceClone({
    sourceId: source.id,
    sourceHeader: source.header,
    sourceEvents: source.events,
    projections: [],
    createdAt: 1_700_000_100_000,
    now: 1_700_000_100_000,
    ...(source.toolHistory === undefined ? {} : { sourceToolHistory: source.toolHistory }),
    ...(title === undefined ? {} : { title }),
  })
}

/** Capture the derived messages and tool history the host would fold at this cut. */
function capturedSource(id, header, events) {
  const session = detachedSession(header, events)
  return {
    id: header.id,
    header,
    events,
    messages: session.deriveMessages(),
    toolHistory: session.toolHistory(),
  }
}

/** A settled turn whose second request introduced one tool through a developer message. */
function toolChangeSource(id = 'session-tool-change') {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_OTHER] },
    reason: 'change',
  })
  const developer = {
    id: 'msg-developer-add',
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'other' }],
  }
  f.add('developer/message', { turn: 1, step: 1, message: developer, headerSeq: SessionSeq(6) }, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT_B, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return capturedSource(id, f.header(id), f.events)
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof SurfaceCloneError, `expected SurfaceCloneError, got ${String(error)}`)
    assert.equal(error.code, code)
    return true
  })
}

// ---------------------------------------------------------------------------
// Module contract and command registration
// ---------------------------------------------------------------------------

test('module contract: host name, injected services, and apply', () => {
  assert.equal(name, 'surface-clone')
  assert.deepEqual(inject, ['commands', 'sessions', 'sessionData', 'sessionPersistence', 'workspaceRegistry'])
  assert.equal(typeof apply, 'function')
})

// ---------------------------------------------------------------------------
// Planner: surface fidelity, tool pairing, and strict refusals
// ---------------------------------------------------------------------------

test('planner preserves the visible surface, native tool pairing, and full tool output', () => {
  const source = basicSource()
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  assert.deepEqual(plan.sourceMessages, source.messages)
  assert.equal(plan.stats.toolCallCount, 1)
  assert.equal(plan.stats.toolResultCount, 1)
  assert.ok(plan.stats.toolResultBytes > RESULT_TEXT.length)
  assert.ok(plan.stats.sourceDroppedEventCount > 0)

  const keptTypes = plan.events.map((event) => event.type)
  assert.ok(!keptTypes.includes('assistant/attempt'))
  assert.ok(keptTypes.includes('tool/call'))
  assert.ok(keptTypes.includes('tool/result'))

  // A session-scoped switch is log-only: it seeds the clone's own state instead
  // of becoming a message, but it must travel instead of reverting to a default.
  const preset = plan.events.find((event) => event.type === 'permission/preset')
  assert.deepEqual(preset.data, { preset: 'danger-full-access' })
  assert.equal(preset.surfaceOp, undefined)
  assert.deepEqual(plan.settings, { preset: 'danger-full-access' })

  const result = plan.events.find((event) => event.type === 'tool/result')
  assert.equal(result.data.message.id, 'msg-tool-1')
  assert.equal(result.data.message.content[0].text, RESULT_TEXT)
  assert.equal(
    Buffer.byteLength(JSON.stringify(result.data.message.content), 'utf8'),
    plan.stats.toolResultBytes,
  )

  // The original assistant block and the re-emitted tool/call keep the raw
  // arguments and call id exactly.
  const assistant = plan.events.find((event) => event.type === 'assistant/message')
  const block = assistant.data.message.content.find((value) => value.type === 'tool-call')
  const call = plan.events.find((event) => event.type === 'tool/call')
  assert.equal(block.id, call.data.callId)
  assert.equal(block.name, call.data.name)
  assert.equal(block.arguments, call.data.arguments)
  assert.equal(call.data.arguments, '{"path":"a.txt"}')
})

/** Event types that carry session-scoped switches rather than history. */
const SWITCH_TYPES = new Set([
  'model/selection',
  'agent-preset/selected',
  'working-directory/change',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'team/mode',
  'plan/mode',
])

/** One settled turn whose log records every session-scoped switch. */
function settingsSource(id = 'session-settings', teamEnabled = true) {
  const f = fixture()
  f.add('model/selection', { provider: 'provider-a', model: 'model-a' })
  f.add('agent-preset/selected', { agentPreset: 'solo' })
  f.add('working-directory/change', { cwd: CWD })
  f.add('permission/preset', { preset: 'danger-full-access' })
  f.add('sandbox/mode', { mode: 'danger-full-access' })
  f.add('approval/policy', { policy: 'never' })
  f.add('team/mode', { enabled: teamEnabled })
  f.add('plan/mode', { active: true })
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return capturedSource(id, f.header(id), f.events)
}

test('session-scoped switches travel with the clone instead of reverting to defaults', () => {
  const source = settingsSource()
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.sourceMessages, source.messages)
  // The host folds each of these to decide how the session runs; a new root
  // session inherits none of them, so the clone has to record them itself.
  assert.deepEqual(plan.settings, {
    preset: 'danger-full-access',
    sandbox: 'danger-full-access',
    approval: 'never',
    teamEnabled: true,
    planActive: true,
  })
  for (const [type, data] of [
    ['model/selection', { provider: 'provider-a', model: 'model-a' }],
    ['agent-preset/selected', { agentPreset: 'solo' }],
    ['working-directory/change', { cwd: CWD }],
    ['permission/preset', { preset: 'danger-full-access' }],
    ['sandbox/mode', { mode: 'danger-full-access' }],
    ['approval/policy', { policy: 'never' }],
    ['team/mode', { enabled: true }],
    ['plan/mode', { active: true }],
  ]) {
    const event = plan.events.find((candidate) => candidate.type === type)
    assert.ok(event !== undefined, `expected the clone to carry ${type}`)
    assert.deepEqual(event.data, data)
    assert.equal(event.surfaceOp, undefined, `${type} must stay log-only`)
  }
  // The switches are part of the clone, so specifying a different one yields a
  // different target instead of silently reusing a clone with stale settings.
  const other = planOf(settingsSource('session-settings', false))
  assert.equal(other.settings.teamEnabled, false)
  assert.notEqual(other.header.id, plan.header.id)
})

test('a source that recorded no switch plans a clone without any', () => {
  const source = settingsSource()
  const events = source.events
    .filter((event) => !SWITCH_TYPES.has(event.type))
    .map((event, index) => ({ ...event, seq: SessionSeq(index) }))
  const plain = {
    ...source,
    events,
    messages: detachedSession(source.header, events).deriveMessages(),
  }
  const plan = planOf(plain)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.settings, {})
  assert.deepEqual(plan.events.filter((event) => SWITCH_TYPES.has(event.type)), [])
})

test('planned events pass the released V4 artifact validator', () => {
  const source = basicSource()
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  const artifact = {
    header: { ...plan.header, delegationDepth: 0 },
    events: plan.events,
    inheritedEventCount: 0,
  }
  assert.doesNotThrow(() => restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES))
})

test('a source without a system node receives an empty protected head', () => {
  const source = basicSource('session-no-system')
  source.events = source.events.filter((event) => event.type !== 'system/message').map((event, index) => ({
    ...event,
    seq: SessionSeq(index),
  }))
  source.messages = detachedSession(source.header, source.events).deriveMessages()
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.sourceMessages, source.messages)
  const head = plan.events.find((event) => event.type === 'system/message')
  assert.deepEqual(head.data.message.content, [])
})

test('a compaction checkpoint is preserved in surface position and shadowed history is omitted', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT1, stream: [] }, { surfaceOp: 'append' })
  f.add('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
  f.add('tool/result', { turn: 1, step: 1, message: TOOL_RESULT }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.add('turn/start', { turn: 2 })
  f.add('step/start', { turn: 2, step: 1 })
  f.add('user/message', USER2, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 2, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 2, step: 1 })
  f.add('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const checkpoint = {
    id: 'msg-checkpoint',
    role: 'user',
    content: [{ type: 'text', text: '[compacted: earlier work]' }],
    source: { kind: 'compact-checkpoint', compactionId: 'compaction-1' },
  }
  f.add('turn/start', { turn: 3 })
  f.add('step/start', { turn: 3, step: 1 })
  f.add('compaction/start', { compactionId: 'compaction-1', turn: 3 })
  f.add('compaction/summary', {
    compactionId: 'compaction-1',
    summary: [{ type: 'text', text: 'summary' }],
    shadowedRange: { start: 3, end: 7 },
    shadowedSeqs: [3, 5, 7],
    shadowedTokenCount: 123,
    provider: 'provider-a',
    model: 'model-a',
  })
  f.add('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: SessionSeq(3), endSeq: SessionSeq(7) },
    sourceEventSeqs: [SessionSeq(18), SessionSeq(19), SessionSeq(3), SessionSeq(5), SessionSeq(7)],
  })
  f.add('compaction/end', { compactionId: 'compaction-1', turn: 3 })
  f.add('step/end', { turn: 3, step: 1 })
  f.add('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const header = f.header('session-compacted')
  const session = detachedSession(header, f.events)
  const source = { id: header.id, header, events: f.events, messages: session.deriveMessages() }
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  assert.deepEqual(plan.sourceMessages, source.messages)
  assert.equal(plan.stats.checkpointCount, 1)
  assert.ok(!plan.events.some((event) => String(event.type).startsWith('compaction/')))
  const clonedCheckpoint = plan.events.find((event) => event.type === 'user/message' && event.data.id === 'msg-checkpoint')
  assert.deepEqual(clonedCheckpoint.data.source, {
    kind: 'compact-checkpoint',
    compactionId: 'compaction-1',
  })
  assert.equal(clonedCheckpoint.surfaceOp, 'append')
  assert.equal(clonedCheckpoint.sourceEventSeqs, undefined)
})

test('a head that comes from a later turn never opens an empty turn', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT1, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.add('turn/start', { turn: 2 })
  f.add('step/start', { turn: 2, step: 1 })
  f.add('user/message', USER2, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 2, step: 1, message: ASSISTANT_B, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 2, step: 1 })
  f.add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  // A checkpoint sealed after turn 2 replaces the first two visible nodes, so it
  // inherits turn 2. The visible head then comes from the later turn 3, exactly
  // like a real compaction whose rewritten prompt is the newest log entry.
  f.add(
    'user/message',
    {
      id: 'msg-checkpoint-head',
      role: 'user',
      content: [{ type: 'text', text: '[compacted: earlier work]' }],
      source: { kind: 'compact-checkpoint', compactionId: 'compaction-head' },
    },
    {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(3), endSeq: SessionSeq(4) },
      sourceEventSeqs: [SessionSeq(3), SessionSeq(4)],
    },
  )
  f.add('turn/start', { turn: 3 })
  f.add('step/start', { turn: 3, step: 1 })
  f.add(
    'system/message',
    { turn: 3, step: 1, message: { ...SYSTEM, id: 'msg-system-v2' } },
    {
      surfaceOp: { op: 'replace', startSeq: SessionSeq(2), endSeq: SessionSeq(2) },
      sourceEventSeqs: [SessionSeq(2)],
    },
  )
  f.add('user/message', { ...USER1, id: 'msg-user-3' }, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 3, step: 1, message: { ...ASSISTANT2, id: 'msg-assistant-3' }, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 3, step: 1 })
  f.add('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const header = f.header('session-late-head')
  const session = detachedSession(header, f.events)
  const source = { id: header.id, header, events: f.events, messages: session.deriveMessages() }
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  const first = plan.sourceSurface.nodes[0]
  assert.equal(f.events[first].type, 'system/message')
  assert.ok(f.events[first].data.turn === 3)
  // The clone's first step carries the head and the checkpoint it precedes; no
  // turn holds only the invisible system prompt.
  const firstStepStart = plan.events.findIndex((event) => event.type === 'step/start')
  const firstStepEnd = plan.events.findIndex((event) => event.type === 'step/end')
  const firstStepTypes = plan.events.slice(firstStepStart, firstStepEnd).map((event) => event.type)
  assert.deepEqual(firstStepTypes, [
    'step/start',
    'system/message',
    'user/message',
    'user/message',
    'assistant/message',
  ])
  assert.equal(plan.events[firstStepStart + 2].data.id, 'msg-checkpoint-head')
  assert.equal(plan.events[0].type, 'turn/start')
  assert.equal(plan.events[1].type, 'step/start')
  const turns = plan.events.filter((event) => event.type === 'turn/start').length
  assert.equal(turns, 2)
  assert.equal(plan.events.filter((event) => event.type === 'turn/end').length, 2)
  for (const [index, event] of plan.events.entries()) {
    if (event.type !== 'turn/start') continue
    const end = plan.events.findIndex((entry) => entry.type === 'turn/end' && entry.seq > event.seq)
    const inner = plan.events.slice(index, end).filter((entry) => entry.surfaceOp === 'append')
    assert.ok(inner.length > 0, 'every turn carries visible content')
  }
  assert.deepEqual(detachedSession(plan.header, plan.events).deriveMessages(), source.messages)
})

test('copied events keep the source timestamps so timing views stay real', () => {
  const source = basicSource('session-timings')
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  const sourceTimes = new Map(source.events.map((event) => [event.seq, event.time]))
  const sourceToolResult = source.events.find((event) => event.type === 'tool/result')
  const clonedToolResult = plan.events.find((event) => event.type === 'tool/result')
  assert.equal(clonedToolResult.time, sourceTimes.get(sourceToolResult.seq))
  const sourceToolCall = source.events.find((event) => event.type === 'tool/call')
  const clonedToolCall = plan.events.find((event) => event.type === 'tool/call')
  assert.equal(clonedToolCall.time, sourceTimes.get(sourceToolCall.seq))

  // Every copied node keeps the timestamp its source event carried, so the
  // views derived from timing (turn duration, model time, tool time, TTFT,
  // decode speed) measure the real history instead of the write order.
  const assistantTimes = new Map(
    source.events
      .filter((event) => event.type === 'assistant/message')
      .map((event) => [event.data.message.id, event.time]),
  )
  for (const event of plan.events.filter((entry) => entry.type === 'assistant/message')) {
    assert.equal(event.time, assistantTimes.get(event.data.message.id))
  }
  const callTimes = new Map(
    source.events.filter((event) => event.type === 'tool/call').map((event) => [event.data.callId, event.time]),
  )
  for (const event of plan.events.filter((entry) => entry.type === 'tool/call')) {
    assert.equal(event.time, callTimes.get(event.data.callId))
  }
  // A step opens at its source step's start, which is what the model-time fold
  // measures from.
  const stepStart = plan.events.find((event) => event.type === 'step/start' && event.data.turn === 1)
  const sourceStepStart = source.events.find((event) => event.type === 'step/start' && event.data.turn === 1)
  assert.equal(stepStart.time, sourceStepStart.time)
  assert.deepEqual(detachedSession(plan.header, plan.events).deriveMessages(), source.messages)
})

test('a tool-declaration series is reproduced and the developer message keeps its binding', () => {
  const source = toolChangeSource()
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  assert.deepEqual(plan.sourceMessages, source.messages)
  assert.equal(plan.stats.developerMessageCount, 1)
  assert.equal(plan.stats.requestHeaderCount, 2)
  const cloned = plan.events.find((event) => event.type === 'developer/message')
  assert.equal(cloned.data.message.id, 'msg-developer-add')
  assert.equal(cloned.data.message.role, 'developer')
  assert.deepEqual(cloned.data.message.content, [{ type: 'tool-addition', toolName: 'other' }])
  const boundHeader = plan.events[cloned.data.headerSeq]
  assert.equal(boundHeader.type, 'request/header')
  assert.ok(boundHeader.seq < cloned.seq)
  assert.ok(boundHeader.data.header.tools.some((tool) => tool.name === 'other'))

  const created = detachedSession(plan.header, plan.events)
  assert.deepEqual(created.toolHistory(), source.toolHistory)
})

test('a removal-only developer message travels without a header binding', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_OTHER] },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'change',
  })
  const removal = {
    id: 'msg-developer-remove',
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-removal', toolName: 'other' }],
  }
  f.add('developer/message', { turn: 1, step: 1, message: removal }, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT_B, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = f.header('session-tool-removal')
  const source = capturedSource('session-tool-removal', header, f.events)
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.sourceMessages, source.messages)
  const cloned = plan.events.find((event) => event.type === 'developer/message')
  assert.equal(cloned.data.headerSeq, undefined)
  const created = detachedSession(plan.header, plan.events)
  assert.deepEqual(created.toolHistory(), source.toolHistory)
})

test('a tool-change source without its folded history is refused', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  const removal = {
    id: 'msg-developer-remove',
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-removal', toolName: 'other' }],
  }
  f.add('developer/message', { turn: 1, step: 1, message: removal }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const header = f.header('session-no-history')
  assertCode(
    () =>
      planSurfaceClone({
        sourceId: header.id,
        sourceHeader: header,
        sourceEvents: f.events,
        projections: [],
        createdAt: 1_700_000_100_000,
        now: 1_700_000_100_000,
      }),
    'UNSUPPORTED_TOOL_HISTORY',
  )
})

test('a shadowed tool change outside the current declaration series is still provable', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_OTHER] },
    reason: 'change',
  })
  const developer = {
    id: 'msg-developer-add',
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'other' }],
  }
  f.add('developer/message', { turn: 1, step: 1, message: developer, headerSeq: SessionSeq(6) }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_OTHER] },
    reason: 'series',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT_B, stream: [] }, { surfaceOp: 'append' })
  f.add('compaction/start', { compactionId: 'compaction-1', turn: 1 })
  f.add('compaction/summary', {
    compactionId: 'compaction-1',
    summary: [{ type: 'text', text: 'summary' }],
    shadowedRange: { start: 3, end: 9 },
    shadowedSeqs: [3, 5, 7, 9],
    shadowedTokenCount: 10,
    provider: 'provider-a',
    model: 'model-a',
  })
  const checkpoint = {
    id: 'msg-checkpoint',
    role: 'user',
    content: [{ type: 'text', text: '[compacted]' }],
    source: { kind: 'compact-checkpoint', compactionId: 'compaction-1' },
  }
  f.add('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: SessionSeq(3), endSeq: SessionSeq(9) },
    sourceEventSeqs: [SessionSeq(3), SessionSeq(5), SessionSeq(7), SessionSeq(9)],
  })
  f.add('compaction/end', { compactionId: 'compaction-1', turn: 1 })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = f.header('session-shadowed-series')
  const source = capturedSource('session-shadowed-series', header, f.events)
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.sourceMessages, source.messages)
  assert.equal(plan.stats.developerMessageCount, 0)
  const created = detachedSession(plan.header, plan.events)
  assert.deepEqual(created.toolHistory(), source.toolHistory)
})

test('a shadowed tool change inside the live series is refused', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_OTHER] },
    reason: 'change',
  })
  const developer = {
    id: 'msg-developer-add',
    role: 'developer',
    source: { kind: 'tool-registry' },
    content: [{ type: 'tool-addition', toolName: 'other' }],
  }
  f.add('developer/message', { turn: 1, step: 1, message: developer, headerSeq: SessionSeq(6) }, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT_B, stream: [] }, { surfaceOp: 'append' })
  f.add('compaction/start', { compactionId: 'compaction-1', turn: 1 })
  f.add('compaction/summary', {
    compactionId: 'compaction-1',
    summary: [{ type: 'text', text: 'summary' }],
    shadowedRange: { start: 3, end: 7 },
    shadowedSeqs: [3, 5, 7],
    shadowedTokenCount: 10,
    provider: 'provider-a',
    model: 'model-a',
  })
  const checkpoint = {
    id: 'msg-checkpoint',
    role: 'user',
    content: [{ type: 'text', text: '[compacted]' }],
    source: { kind: 'compact-checkpoint', compactionId: 'compaction-1' },
  }
  f.add('user/message', checkpoint, {
    surfaceOp: { op: 'replace', startSeq: SessionSeq(3), endSeq: SessionSeq(7) },
    sourceEventSeqs: [SessionSeq(3), SessionSeq(5), SessionSeq(7)],
  })
  f.add('compaction/end', { compactionId: 'compaction-1', turn: 1 })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const header = f.header('session-shadowed-live')
  const source = capturedSource('session-shadowed-live', header, f.events)
  const plan = planOf(source)
  assertCode(() => preflightPlan(plan, inspect), 'UNSUPPORTED_TOOL_HISTORY')
})

test('a tool-result replacement contributes its current visible content, not the shadowed original', () => {
  const f = fixture()
  const original = {
    id: 'msg-tool-1',
    role: 'tool',
    source: { kind: 'tool', callId: 'call-1' },
    toolCallId: 'call-1',
    content: [{ type: 'text', text: 'ORIGINAL-CONTENT-THAT-MUST-NOT-SURVIVE' }],
  }
  const replacement = {
    ...original,
    content: [{ type: 'text', text: 'PRUNED-VISIBLE-CONTENT' }],
  }
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT1, stream: [] }, { surfaceOp: 'append' })
  f.add('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
  f.add('tool/result', { turn: 1, step: 1, message: original }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  f.add('turn/start', { turn: 2 })
  f.add('step/start', { turn: 2, step: 1 })
  f.add('compaction/prune', {
    shadowedRange: { start: 7, end: 7 },
    shadowedSeqs: [7],
    shadowedTokenCount: 10,
  })
  f.add('tool/result', { turn: 1, step: 1, message: replacement }, {
    surfaceOp: { op: 'replace', startSeq: SessionSeq(7), endSeq: SessionSeq(7) },
    sourceEventSeqs: [SessionSeq(7)],
  })
  f.add('step/end', { turn: 2, step: 1 })
  f.add('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const header = f.header('session-replaced')
  const session = detachedSession(header, f.events)
  const source = { id: header.id, header, events: f.events, messages: session.deriveMessages() }
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.deepEqual(plan.sourceMessages, source.messages)
  const cloned = plan.events.find((event) => event.type === 'tool/result')
  assert.equal(cloned.data.message.content[0].text, 'PRUNED-VISIBLE-CONTENT')
  assert.ok(!JSON.stringify(plan.events).includes('ORIGINAL-CONTENT-THAT-MUST-NOT-SURVIVE'))
})

// ---------------------------------------------------------------------------
// Log-only records that travel with a retained surface node
// ---------------------------------------------------------------------------

/** The host's image-offload projection, reduced to its durable decision. */
const OFFLOAD_PROJECTION = {
  type: 'image/offload',
  project(event, context) {
    const messages = new Map()
    for (const target of event.data.targets) {
      const source = context.events[target.seq - context.baseSeq]
      const message = context.messages.get(target.seq)
        ?? (source.type === 'user/message' ? source.data : source.data.message)
      let imageIndex = 0
      let selected = 0
      const visit = (blocks) => {
        let next
        for (const [index, block] of blocks.entries()) {
          let projected = block
          if (block.type === 'image') {
            if (imageIndex === target.imageIndexes[selected]) {
              projected = { ...block, offloaded: true }
              selected += 1
            }
            imageIndex += 1
          }
          if (projected !== block) next ??= blocks.slice(0, index)
          next?.push(projected)
        }
        return next ?? blocks
      }
      messages.set(target.seq, { ...message, content: visit(message.content) })
    }
    return messages
  },
}

const IMAGE_ONE = { attachmentId: 'att-image-one', mediaType: 'image/png', bytes: 68, width: 2, height: 2, name: 'one.png' }
const IMAGE_TWO = { attachmentId: 'att-image-two', mediaType: 'image/jpeg', bytes: 96, width: 3, height: 2, name: 'two.png' }

/** A settled turn whose retained user message carries two input images, both retired. */
function imageSource(id = 'session-images') {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', {
    id: 'msg-user-images',
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: 'compare these two renders' },
      { type: 'image', attachment: IMAGE_ONE },
      { type: 'image', attachment: IMAGE_TWO },
    ],
  }, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  // The route rejected the image bytes twice, retiring one occurrence per retry.
  f.add('image/offload', { targets: [{ seq: SessionSeq(3), imageIndexes: [0] }] })
  f.add('image/offload', { targets: [{ seq: SessionSeq(3), imageIndexes: [1] }] })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { id, header: f.header(id), events: f.events }
}

const NOT_STARTED_TEXT = 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.'
const FORKED_NOT_STARTED_TEXT = 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.'

/** A settled turn whose advertised call never recorded a start, only a repair result. */
function repairSource(kind, id) {
  const f = fixture()
  // Log-only records the clone does not copy keep the source and the target
  // sequences apart, so a re-minted identity is visible.
  f.add('permission/preset', { preset: 'danger-full-access' })
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/attempt', { turn: 1, step: 1, stream: [] })
  f.add('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'msg-assistant-repair',
      role: 'assistant',
      source: { kind: 'model', provider: 'provider-a', model: 'model-a' },
      content: [{ type: 'tool-call', id: 'call-repair', name: 'read', arguments: '{"path":"b.txt"}' }],
    },
  }, { surfaceOp: 'append' })
  const resultSeq = f.events.length
  f.add('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: `${kind}-tool-result-call-repair-${resultSeq}`,
      role: 'tool',
      toolCallId: 'call-repair',
      isError: true,
      source: { kind: 'tool', callId: 'call-repair' },
      content: [{ type: 'text', text: kind === 'forked' ? FORKED_NOT_STARTED_TEXT : NOT_STARTED_TEXT }],
    },
    error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
  }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { id, header: f.header(id), events: f.events }
}

const TOOL_RUN_CODE = { name: 'run_code', description: 'run a program', parameters: { type: 'object', properties: {} } }
const RUN_CODE_ARGS = '{"code":"print(1)"}'

/** A settled turn whose `run_code` call dispatched one tool and one nested sub-call. */
function dispatchSource(id = 'session-ptc') {
  const f = fixture()
  const dispatch = (type, parentCallId, subCallId, name, args, text) => f.add(type, {
    rootCallId: 'call-rc',
    parentCallId,
    subCallId,
    name,
    arguments: args,
    ...(type === 'tool/ptc-dispatch' ? { isError: false, content: [{ type: 'text', text }] } : {}),
  })
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: [...TOOLS, TOOL_RUN_CODE] },
    reason: 'initial',
  })
  f.add('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: {
      id: 'msg-assistant-ptc',
      role: 'assistant',
      source: { kind: 'model', provider: 'provider-a', model: 'model-a' },
      content: [{ type: 'tool-call', id: 'call-rc', name: 'run_code', arguments: RUN_CODE_ARGS }],
    },
  }, { surfaceOp: 'append' })
  f.add('tool/call', { turn: 1, step: 1, callId: 'call-rc', name: 'run_code', arguments: RUN_CODE_ARGS })
  dispatch('tool/ptc-dispatch-start', 'call-rc', 'call-rc:ptc:1', 'read', { path: 'a.txt' })
  dispatch('tool/ptc-dispatch', 'call-rc', 'call-rc:ptc:1', 'read', { path: 'a.txt' }, 'file body')
  dispatch('tool/ptc-dispatch-start', 'call-rc:ptc:1', 'call-rc:ptc:1:ptc:1', 'todo_write', { todos: [] })
  dispatch('tool/ptc-dispatch', 'call-rc:ptc:1', 'call-rc:ptc:1:ptc:1', 'todo_write', { todos: [] }, 'ok')
  f.add('tool/result', {
    turn: 1,
    step: 1,
    message: {
      id: 'msg-tool-rc',
      role: 'tool',
      toolCallId: 'call-rc',
      source: { kind: 'tool', callId: 'call-rc' },
      content: [{ type: 'text', text: 'done' }],
    },
  }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return { id, header: f.header(id), events: f.events }
}

function planWith(source, projections) {
  return planSurfaceClone({
    sourceId: source.id,
    sourceHeader: source.header,
    sourceEvents: source.events,
    projections,
    createdAt: 1_700_000_100_000,
    now: 1_700_000_100_000,
  })
}

test('an offloaded image block is materialized into the cloned message', () => {
  const source = imageSource()
  const plan = planWith(source, [OFFLOAD_PROJECTION])
  preflightPlan(plan, inspect)
  const user = plan.sourceMessages.find((message) => message.id === 'msg-user-images')
  assert.equal(user.content[1].offloaded, true)
  assert.equal(user.content[2].offloaded, true)
  const cloned = plan.events.find((event) => event.type === 'user/message')
  assert.equal(cloned.data.content[0].text, 'compare these two renders')
  assert.equal(cloned.data.content[1].offloaded, true)
  assert.equal(cloned.data.content[2].offloaded, true)
  // The decision never enters the target: the block itself carries it.
  assert.equal(plan.events.some((event) => String(event.type) === 'image/offload'), false)
  assert.deepEqual(plan.targetMessages, plan.sourceMessages)
  const derived = detachedSession(plan.header, plan.events).deriveMessages()
  assert.deepEqual(derived, plan.targetMessages)
})

test('a crashed tool request is repaired from its recorded result', () => {
  const source = repairSource('interrupted', 'session-repair-crash')
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.equal(plan.events.some((event) => String(event.type) === 'tool/call'), false)
  const result = plan.events.find((event) => String(event.type) === 'tool/result')
  assert.match(String(result.data.message.id), /^interrupted-tool-result-call-repair-\d+$/u)
  assert.deepEqual(result.data.error, { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' })
  assert.equal(plan.stats.toolRepairCount, 1)
  assert.equal(plan.stats.toolCallCount, 0)
  assert.deepEqual(plan.targetMessages, plan.sourceMessages)
  const derived = detachedSession(plan.header, plan.events).deriveMessages()
  assert.deepEqual(derived, plan.targetMessages)
})

test('a fork-repaired tool request re-mints the sequence inside its identity', () => {
  const source = repairSource('forked', 'session-repair-fork')
  const sourceResult = source.events.find((event) => String(event.type) === 'tool/result')
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  const result = plan.events.find((event) => String(event.type) === 'tool/result')
  // The host requires this identity to end in the row's own sequence, which the
  // clone renumbers; everything the model sees stays byte-identical.
  assert.equal(result.data.message.id, `forked-tool-result-call-repair-${result.seq}`)
  assert.equal(result.data.message.content[0].text, FORKED_NOT_STARTED_TEXT)
  assert.deepEqual(result.data.error, sourceResult.data.error)
  assert.equal(plan.stats.toolRepairCount, 1)
  const changed = plan.targetMessages.filter((message, index) => message.id !== plan.sourceMessages[index].id)
  assert.equal(changed.length, 1)
  assert.equal(changed[0].id, result.data.message.id)
  assert.deepEqual(
    changed.map((message) => ({ ...message, id: '#' })),
    plan.sourceMessages.filter((message) => message.id === sourceResult.data.message.id)
      .map((message) => ({ ...message, id: '#' })),
  )
  const derived = detachedSession(plan.header, plan.events).deriveMessages()
  assert.deepEqual(derived, plan.targetMessages)
})

test('programmatic dispatch records travel with their root call', () => {
  const source = dispatchSource()
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  const types = plan.events.map((event) => String(event.type))
  const call = types.indexOf('tool/call')
  const result = types.indexOf('tool/result')
  assert.deepEqual(types.slice(call, result + 1), [
    'tool/call',
    'tool/ptc-dispatch-start',
    'tool/ptc-dispatch',
    'tool/ptc-dispatch-start',
    'tool/ptc-dispatch',
    'tool/result',
  ])
  assert.equal(plan.stats.ptcDispatchCount, 4)
  const copied = plan.events.filter((event) => String(event.type).startsWith('tool/ptc-dispatch'))
  const recorded = source.events.filter((event) => String(event.type).startsWith('tool/ptc-dispatch'))
  assert.deepEqual(copied.map((event) => event.data), recorded.map((event) => event.data))
  assert.deepEqual(copied.map((event) => event.time), recorded.map((event) => event.time))
  assert.deepEqual(plan.targetMessages, plan.sourceMessages)
})

test('a broken dispatch lifecycle is refused when its root call is copied', () => {
  const source = dispatchSource('session-ptc-broken')
  // The nested sub-call starts but never settles.
  source.events = source.events
    .filter((event) => !(String(event.type) === 'tool/ptc-dispatch' && event.data.subCallId === 'call-rc:ptc:1:ptc:1'))
    .map((event, index) => ({ ...event, seq: SessionSeq(index) }))
  assertCode(() => planOf(source), 'UNSUPPORTED_PTC')
})

test('dispatch records of a call that is not on the surface stay behind', () => {
  const source = dispatchSource('session-ptc-shadowed')
  // What a checkpoint replacement leaves in the log: the visible call and its
  // result are gone, the log-only sub-call records are not surface nodes. One of
  // them is left unsettled on purpose: a record that is not copied cannot make
  // the clone unreadable.
  const dropped = new Set(['assistant/message', 'tool/call', 'tool/result'])
  source.events = source.events
    .filter((event) => !dropped.has(String(event.type)))
    .filter((event) => !(String(event.type) === 'tool/ptc-dispatch' && event.data.subCallId === 'call-rc:ptc:1:ptc:1'))
    .map((event, index) => ({ ...event, seq: SessionSeq(index) }))
  const plan = planOf(source)
  preflightPlan(plan, inspect)
  assert.equal(plan.events.some((event) => String(event.type).startsWith('tool/ptc-dispatch')), false)
  assert.equal(plan.stats.ptcDispatchCount, 0)
})

test('open step, open turn, and open compaction are refused', () => {
  const openStep = fixture()
  openStep.add('turn/start', { turn: 1 })
  openStep.add('step/start', { turn: 1, step: 1 })
  openStep.add('user/message', USER1, { surfaceOp: 'append' })
  assertCode(() => planOf({ id: SessionId('s-open-step'), header: openStep.header('s-open-step'), events: openStep.events, messages: [] }), 'SOURCE_OPEN_STEP')

  const openTurn = fixture()
  openTurn.add('turn/start', { turn: 1 })
  openTurn.add('step/start', { turn: 1, step: 1 })
  openTurn.add('user/message', USER1, { surfaceOp: 'append' })
  openTurn.add('step/end', { turn: 1, step: 1 })
  assertCode(() => planOf({ id: SessionId('s-open-turn'), header: openTurn.header('s-open-turn'), events: openTurn.events, messages: [] }), 'SOURCE_OPEN_TURN')

  const openCompaction = basicSource('session-open-compaction')
  openCompaction.events.push({
    type: 'compaction/start',
    seq: SessionSeq(openCompaction.events.length),
    time: 1_700_000_200_000,
    data: { compactionId: 'open', turn: null },
  })
  assertCode(() => planOf(openCompaction), 'SOURCE_OPEN_COMPACTION')
})

test('a missing tool call, missing result, and mismatched pair are refused', () => {
  const missingCall = basicSource('session-missing-call')
  missingCall.events = missingCall.events.filter((event) => event.type !== 'tool/call').map((event, index) => ({
    ...event,
    seq: SessionSeq(index),
  }))
  assertCode(() => planOf(missingCall), 'TOOL_CALL_MISSING')

  const missingResult = basicSource('session-missing-result')
  missingResult.events = missingResult.events.filter((event) => event.type !== 'tool/result').map((event, index) => ({
    ...event,
    seq: SessionSeq(index),
  }))
  assertCode(() => planOf(missingResult), 'TOOL_CALL_UNRESOLVED')

  const mismatch = basicSource('session-mismatch')
  const call = mismatch.events.find((event) => event.type === 'tool/call')
  call.data = { ...call.data, arguments: '{"path":"different.txt"}' }
  assertCode(() => planOf(mismatch), 'TOOL_CALL_MISMATCH')
})

test('subagent sessions, unfolded offload decisions, and missing historical tool definitions are refused', () => {
  const subagent = basicSource('session-subagent')
  subagent.header = { ...subagent.header, origin: 'subagent', delegationDepth: 1 }
  assertCode(() => planOf(subagent), 'SOURCE_SUBAGENT')

  // Without the host's image-offload projection the surface cannot be folded at
  // all, so the clone refuses instead of silently keeping the images visible.
  const offload = basicSource('session-offload')
  offload.events.push({
    type: 'image/offload',
    seq: SessionSeq(offload.events.length),
    time: 1_700_000_400_000,
    data: { targets: [{ seq: SessionSeq(3), imageIndexes: [0] }] },
  })
  assertCode(() => planOf(offload), 'UNSUPPORTED_PROJECTION')

  const noToolDefinition = basicSource('session-tool-history')
  const headerEvent = noToolDefinition.events.find((event) => event.type === 'request/header')
  headerEvent.data = {
    ...headerEvent.data,
    header: {
      ...headerEvent.data.header,
      tools: [{ name: 'other', description: 'other', parameters: { type: 'object', properties: {} } }],
    },
  }
  assertCode(() => planOf(noToolDefinition), 'UNSUPPORTED_TOOL_HISTORY')
})

test('visible attachments are checked before writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-attachment-'))
  try {
    const present = join(root, 'present.png')
    await writeFile(present, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const message = {
      id: 'msg-image',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: 'attachment-1', name: 'pic.png' } }],
    }
    const presentChecker = {
      imageHostPath: () => present,
      fileHostPath: () => undefined,
    }
    assert.doesNotThrow(() => assertAttachments([message], presentChecker))
    const missingChecker = {
      imageHostPath: () => join(root, 'missing.png'),
      fileHostPath: () => undefined,
    }
    assertCode(() => assertAttachments([message], missingChecker), 'MISSING_ATTACHMENT')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the source must be idle with an empty inbox', async () => {
  const source = basicSource()
  const toolHistory = { tools: TOOLS, updates: [] }
  const session = {
    id: source.id,
    header: source.header,
    seq: source.events.length,
    readEvents: async () => source.events,
    deriveMessages: () => source.messages,
    toolHistory: () => toolHistory,
  }
  await assert.rejects(
    () => snapshotLiveSource({ status: 'running', inbox: { nextTurn: [], nextStep: [] }, session }),
    (error) => error instanceof SurfaceCloneError && error.code === 'SOURCE_BUSY',
  )
  await assert.rejects(
    () => snapshotLiveSource({ status: 'idle', inbox: { nextTurn: [USER1], nextStep: [] }, session }),
    (error) => error instanceof SurfaceCloneError && error.code === 'SOURCE_INBOX_NOT_EMPTY',
  )
  const captured = await snapshotLiveSource({ status: 'idle', inbox: { nextTurn: [], nextStep: [] }, session })
  assert.deepEqual(captured.messages, source.messages)
  assert.equal(captured.events.length, source.events.length)
  assert.deepEqual(captured.toolHistory, toolHistory)
})

// ---------------------------------------------------------------------------
// Durable write, cold read, idempotent retry, and workspace attachment
// ---------------------------------------------------------------------------

async function openStore(root) {
  const ctx = new Context()
  await jsonl.apply(ctx, { root, compression: 'zstd' })
  await Promise.all([ctx.plugin(SessionStore), ctx.plugin(PersistedSessionDataService)])
  return ctx
}

function workspaceFor(sourceId, { failAttach = false } = {}) {
  const attached = []
  const workspace = {
    id: 'workspace-1',
    path: CWD,
    title: 'Surface Clone Test',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessionIds: [sourceId],
    setTitle: async () => {},
    attachSession: async (id) => {
      if (failAttach) throw new Error('simulated workspace write failure')
      attached.push(id)
      if (!workspace.sessionIds.includes(id)) workspace.sessionIds = [id, ...workspace.sessionIds]
    },
    insertSessionBefore: async () => {},
    detachSession: async () => {},
    status: async () => 'ok',
  }
  const registry = {
    list: () => [workspace],
    resolveByPath: async (path) => (path === CWD ? workspace : undefined),
  }
  return { workspace, registry, attached, setFailAttach(value) { failAttach = value } }
}

async function readBack(persistence, id) {
  const handle = await persistence.open(id, 'read')
  try {
    const { events } = await handle.read(0)
    return { header: handle.header, inheritedEventCount: handle.inheritedEventCount, events }
  } finally {
    await handle.close()
  }
}

test('writes a real V4 JSONL artifact, cold-reads it, and reuses it on retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-'))
  try {
    const source = basicSource('session-durable')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry, workspace, attached } = workspaceFor(source.id)
    const dependencies = { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] }
    const request = {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      now: 1_700_000_500_000,
    }

    const result = await createSurfaceClone(dependencies, request)
    assert.equal(result.reused, false)
    assert.equal(result.workspace, workspace)
    assert.ok(attached.includes(result.id))
    assert.equal(String(result.header.id), String(result.id))
    assert.equal(result.header.isSeeded, false)
    assert.equal(result.header.cwd, CWD)
    assert.equal(result.header.delegationDepth, 0)

    const listed = await persistence.list()
    assert.equal(listed.filter((entry) => String(entry.header.id) === String(result.id)).length, 1)
    const stored = await readBack(persistence, result.id)
    assert.equal(stored.events.length, result.stats.outputEventCount)
    assert.doesNotThrow(() =>
      restoreReleasedV4Artifact(
        { header: stored.header, events: stored.events, inheritedEventCount: stored.inheritedEventCount },
        KNOWN_SESSION_EVENT_TYPES,
      ),
    )
    const storedMessages = detachedSession(stored.header, stored.events, stored.inheritedEventCount).deriveMessages()
    assert.deepEqual(storedMessages, source.messages)
    const storedResult = stored.events.find((event) => event.type === 'tool/result')
    const storedBytes = Buffer.byteLength(JSON.stringify(storedResult.data.message.content), 'utf8')
    assert.equal(storedBytes, result.stats.toolResultBytes)
    assert.equal(storedResult.data.message.content[0].text, RESULT_TEXT)

    const artifactPaths = await readdir(root, { recursive: true })
    assert.ok(artifactPaths.some((path) => String(path).endsWith('session.v4.jsonl.zstd')))
    assert.ok(artifactPaths.some((path) => String(path).includes(String(result.id))))

    // A second invocation at the same cut reuses the stored target.
    const again = await createSurfaceClone(dependencies, request)
    assert.equal(again.reused, true)
    assert.equal(String(again.id), String(result.id))
    const listedAgain = await persistence.list()
    assert.equal(listedAgain.filter((entry) => String(entry.header.id) === String(result.id)).length, 1)

    // A second process opens the same root and reads the artifact.
    const coldCtx = await openStore(root)
    const cold = await readBack(coldCtx.sessionPersistence, result.id)
    assert.equal(cold.events.length, result.stats.outputEventCount)
    const coldMessages = detachedSession(cold.header, cold.events, cold.inheritedEventCount).deriveMessages()
    assert.deepEqual(coldMessages, source.messages)
    assert.ok((await coldCtx.sessionPersistence.list()).some((entry) => String(entry.header.id) === String(result.id)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a command record in the source log does not turn the next run into a new clone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-command-record-'))
  try {
    const source = basicSource('session-command-record')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id)
    const dependencies = { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] }
    const first = await createSurfaceClone(dependencies, {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      now: 1_700_000_900_000,
    })
    assert.equal(first.reused, false)

    // The host records the invocation and its result in the source log, so the
    // next run sees a longer log at the same cut. That must reuse the stored
    // clone instead of minting a second one with a fresh title.
    const tail = source.events.at(-1).time
    const recorded = capturedSource(source.id, source.header, [
      ...source.events,
      {
        type: 'command/run',
        seq: SessionSeq(source.events.length),
        time: tail + 1000,
        data: { commandId: 'cmd-1', name: 'surface-clone', args: ' ', source: { kind: 'user' } },
      },
      {
        type: 'command/done',
        seq: SessionSeq(source.events.length + 1),
        time: tail + 2000,
        data: { commandId: 'cmd-1', kind: 'success', text: `Created ${String(first.id)}` },
      },
    ])
    const second = await createSurfaceClone(dependencies, {
      sourceId: recorded.id,
      sourceHeader: recorded.header,
      sourceEvents: recorded.events,
      sourceMessages: recorded.messages,
      now: 1_700_000_900_000,
    })
    assert.equal(second.reused, true)
    assert.equal(String(second.id), String(first.id))
    assert.equal((await persistence.list()).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a tool-change clone round-trips through the real V4 JSONL backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-tools-'))
  try {
    const source = toolChangeSource('session-tool-change-durable')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id)
    const dependencies = { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] }
    const result = await createSurfaceClone(dependencies, {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      sourceToolHistory: source.toolHistory,
      now: 1_700_000_700_000,
    })
    const stored = await readBack(persistence, result.id)
    const restored = detachedSession(stored.header, stored.events, stored.inheritedEventCount)
    assert.deepEqual(restored.deriveMessages(), source.messages)
    assert.deepEqual(restored.toolHistory(), source.toolHistory)

    // Re-running the exact cut reuses the stored target instead of writing a
    // second log with a different declaration series.
    const again = await createSurfaceClone(dependencies, {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      sourceToolHistory: source.toolHistory,
      now: 1_700_000_700_000,
    })
    assert.equal(again.reused, true)
    assert.equal(String(again.id), String(result.id))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dispatch and repair records survive the real V4 JSONL backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-logonly-'))
  try {
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const cases = [
      dispatchSource('session-durable-ptc'),
      repairSource('forked', 'session-durable-repair'),
      repairSource('interrupted', 'session-durable-interrupted'),
    ]
    for (const source of cases) {
      const { registry, attached } = workspaceFor(source.id)
      const plan = planOf(source)
      const live = detachedSession(source.header, source.events)
      const result = await createSurfaceClone(
        { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] },
        {
          sourceId: source.id,
          sourceHeader: source.header,
          sourceEvents: source.events,
          sourceMessages: live.deriveMessages(),
          now: 1_700_000_800_000,
        },
      )
      assert.equal(result.reused, false)
      assert.ok(attached.includes(result.id))
      const stored = await readBack(persistence, result.id)
      // The stored representation must pass the same readers the host uses.
      assert.doesNotThrow(() => restoreReleasedV4Artifact(
        { header: stored.header, events: stored.events, inheritedEventCount: stored.inheritedEventCount },
        KNOWN_SESSION_EVENT_TYPES,
      ))
      const restored = detachedSession(stored.header, stored.events, stored.inheritedEventCount)
      assert.deepEqual(restored.deriveMessages(), plan.targetMessages)
      const dispatched = stored.events.filter((event) => String(event.type).startsWith('tool/ptc-dispatch'))
      assert.equal(dispatched.length, plan.stats.ptcDispatchCount)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed workspace attach leaves one stored target and a retry attaches it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-attach-'))
  try {
    const source = basicSource('session-attach-retry')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id, { failAttach: true })
    const dependencies = { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] }
    const request = {
      sourceId: source.id,
      sourceHeader: source.header,
      sourceEvents: source.events,
      sourceMessages: source.messages,
      now: 1_700_000_600_000,
    }

    let failure
    try {
      await createSurfaceClone(dependencies, request)
      assert.fail('expected ATTACH_FAILED')
    } catch (error) {
      failure = error
    }
    assert.ok(failure instanceof SurfaceCloneError)
    assert.equal(failure.code, 'ATTACH_FAILED')
    assert.match(failure.message, /attach session-/)
    const listed = await persistence.list()
    assert.equal(listed.length, 1)
    const storedId = listed[0].header.id

    const { registry: retryRegistry, attached } = workspaceFor(source.id)
    const attachedResult = await attachExistingClone(
      { sessionData: ctx.sessionData, persistence, workspaceRegistry: retryRegistry, projections: [] },
      storedId,
    )
    assert.deepEqual(attachedResult.header, listed[0].header)
    assert.ok(attached.includes(storedId))

    // Re-running the same create also reuses and attaches rather than writing a
    // second session.
    const retried = await createSurfaceClone(
      { sessionData: ctx.sessionData, persistence, workspaceRegistry: retryRegistry, projections: [] },
      request,
    )
    assert.equal(retried.reused, true)
    assert.equal(String(retried.id), String(storedId))
    assert.equal((await persistence.list()).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an existing target with a different prefix is a conflict, not a silent overwrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-conflict-'))
  try {
    const source = basicSource('session-conflict')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id)
    const now = 1_700_000_700_000
    const targetId = planOf(source).header.id
    const header = {
      version: 4,
      id: targetId,
      createdAt: now,
      cwd: CWD,
      isSeeded: false,
      delegationDepth: 0,
    }
    const handle = await persistence.create(header, { inheritedEventCount: 0 })
    try {
      await handle.append([
        { type: 'turn/start', seq: SessionSeq(0), time: now, data: { turn: 1 } },
        { type: 'step/start', seq: SessionSeq(1), time: now, data: { turn: 1, step: 1 } },
        {
          type: 'system/message',
          seq: SessionSeq(2),
          time: now,
          data: {
            turn: 1,
            step: 1,
            message: { id: 'system', role: 'system', content: [], source: { kind: 'system-prompt' } },
          },
          surfaceOp: 'append',
        },
        { type: 'step/end', seq: SessionSeq(3), time: now, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: SessionSeq(4), time: now, data: { turn: 1, reason: { kind: 'completed' } } },
      ])
      await handle.flush()
    } finally {
      await handle.close()
    }
    await assert.rejects(
      createSurfaceClone(
        { sessionData: ctx.sessionData, persistence, workspaceRegistry: registry, projections: [] },
        {
          sourceId: source.id,
          sourceHeader: source.header,
          sourceEvents: source.events,
          sourceMessages: source.messages,
          now,
        },
      ),
      (error) => error instanceof SurfaceCloneError && error.code === 'TARGET_CONFLICT',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Command surface
// ---------------------------------------------------------------------------

test('the command previews, creates, reuses, attaches, and refuses a busy source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-command-'))
  try {
    const source = basicSource('session-command')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry, workspace, attached, setFailAttach } = workspaceFor(source.id)
    const registered = []
    const published = []
    const events = new Context()
    events.on('api-session/added', (summary) => {
      assert.ok(workspace.sessionIds.includes(summary.sessionId))
      published.push(summary)
    })
    const fakeCtx = {
      commands: { register(definition) { registered.push(definition); return () => {} } },
      sessions: { messageProjections: [], get() { return undefined } },
      sessionData: ctx.sessionData,
      emit: events.emit.bind(events),
      sessionPersistence: persistence,
      workspaceRegistry: registry,
      logger: { warn() {}, error() {} },
      effect(callback) { callback() },
      get() { return undefined },
    }
    apply(fakeCtx)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, 'surface-clone')
    assert.equal(registered[0].definitionId, '@zhourenke/dsh-surface-clone')
    assert.match(registered[0].input.hint, /preview/)

    const signal = new AbortController().signal
    const forwarded = []
    const invocation = (rawInput, status = 'idle', inbox = { nextTurn: [], nextStep: [] }) => ({
      commandId: 'command-1',
      agent: {
        status,
        inbox,
        followup(message) { forwarded.push(message) },
        session: {
          id: source.id,
          header: source.header,
          seq: source.events.length,
          readEvents: async () => source.events,
          deriveMessages: () => source.messages,
        },
      },
      rawInput,
      attachments: [],
      signal,
    })

    // Everything after the outcome line: preview and apply must report the same
    // fields in the same order, so a preview is the write's report minus the write.
    const body = (text) => text.split('\n').slice(1).join('\n')
    const before = (await persistence.list()).length
    const preview = await registered[0].handler(invocation('preview'))
    assert.equal(preview.kind, 'success')
    assert.match(preview.text, /^Preview only; nothing was written\. Applying this would create the session below\./)
    assert.match(preview.text, /^Target: session-[0-9a-f]{8}-/m)
    assert.match(preview.text, /^Source: session-command$/m)
    assert.match(preview.text, /^Workspace: /m)
    assert.match(preview.text, /^Working directory: /m)
    assert.match(preview.text, /^Turns: \d+$/m)
    assert.match(preview.text, /^Steps: \d+$/m)
    // How the clone will run is part of the report, so a preview states it too.
    assert.match(preview.text, /^Permission: preset danger-full-access$/m)
    assert.equal((await persistence.list()).length, before)
    assert.equal(published.length, 0)

    const start = Date.now()
    const created = await registered[0].handler(invocation(''))
    assert.equal(created.kind, 'success', created.text)
    assert.match(created.text, /^Created and attached the session below\./)
    assert.equal(body(preview.text), body(created.text))
    assert.equal((await persistence.list()).length, before + 1)

    // The same cut is now stored, so the preview must say so before anything is
    // written, with the same body the write will report.
    const previewAgain = await registered[0].handler(invocation('preview'))
    assert.equal(previewAgain.kind, 'success')
    assert.match(previewAgain.text, /^Preview only; nothing was written\. Applying this would reuse the session below\./)
    assert.equal(body(previewAgain.text), body(created.text))
    assert.equal((await persistence.list()).length, before + 1)

    const reused = await registered[0].handler(invocation('apply'))
    assert.equal(reused.kind, 'success')
    assert.match(reused.text, /^Reused the session below; it already existed for this source cut\./)
    assert.equal(body(reused.text), body(created.text))
    assert.equal((await persistence.list()).length, before + 1)

    const targetId = /^Target: (session-[0-9a-f-]{36})$/m.exec(created.text)[1]
    const attach = await registered[0].handler(invocation(`attach ${String(targetId)}`))
    assert.equal(attach.kind, 'success')
    assert.match(attach.text, /^Attached the stored session below to its workspace\./)
    assert.match(attach.text, new RegExp(`^Target: ${String(targetId)}$`, 'm'))
    assert.ok(attached.includes(targetId))
    assert.equal(published.length, 3)
    const stored = await readBack(persistence, targetId)
    assert.ok(stored.header.createdAt >= start)
    // A profile without a projection registry has no cell to announce, so the
    // row states only the header facts — the same row the host's own cold list
    // read produces when nothing serves a block. A clone in such a profile is
    // still stored, attached, and openable by id.
    assert.deepEqual(published[0], {
      sessionId: targetId,
      cwd: CWD,
      updatedAt: stored.header.createdAt,
      agentAvailable: false,
      formatStatus: 'current',
      running: false,
      blank: false,
    })
    assert.deepEqual(published, [published[0], published[0], published[0]])

    setFailAttach(true)
    const failed = await registered[0].handler(invocation(`attach ${String(targetId)}`))
    assert.equal(failed.kind, 'error')
    assert.equal(published.length, 3)
    setFailAttach(false)

    const busy = await registered[0].handler(invocation('', 'running'))
    assert.equal(busy.kind, 'error')
    assert.match(busy.text, /still running a turn/)

    const pending = await registered[0].handler(
      invocation('', 'idle', { nextTurn: [USER1], nextStep: [] }),
    )
    assert.equal(pending.kind, 'error')
    assert.match(pending.text, /queued message/)

    const unknown = await registered[0].handler(invocation('nonsense'))
    assert.equal(unknown.kind, 'success')
    assert.match(unknown.text, /not a recognized/)
    assert.ok(unknown.text.includes('\n'))
    assert.ok(unknown.text.includes('/surface-clone nonsense'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(forwarded.length, 1)
    assert.equal(forwarded[0].role, 'user')
    assert.equal(forwarded[0].content[0].text, '/surface-clone nonsense')

    const prose = await registered[0].handler(invocation('preview 确实可用的文字不能丢'))
    assert.equal(prose.kind, 'success')
    assert.ok(prose.text.includes('/surface-clone preview 确实可用的文字不能丢'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(forwarded.length, 2)
    assert.equal(forwarded[1].content[0].text, '/surface-clone preview 确实可用的文字不能丢')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the published row is the cache block, filtered to the summary keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-publish-block-'))
  try {
    const source = basicSource('session-publish-block')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id)
    const registered = []
    const published = []
    const events = new Context()
    events.on('api-session/added', (summary) => { published.push(summary) })
    // Two publications: the create and an explicit attach. The second block
    // omits the title cell, which must stay unknown instead of becoming null.
    const promptAt = Date.now() + 60_000
    // Two publications: the create and an explicit attach. The second block
    // omits the title cell, which must stay unknown instead of becoming null.
    const blocks = [
      {
        asOfSeq: 4321,
        values: {
          title: '来自缓存 (1)',
          sessionListMetadata: { blank: false, lastPromptAt: promptAt },
          todos: [{ id: 'todo-1' }],
        },
      },
      {
        asOfSeq: 4322,
        values: { sessionListMetadata: { blank: false, lastPromptAt: promptAt } },
      },
    ]
    const summaryKeys = new Set(['title', 'sessionListMetadata'])
    const reads = []
    const writes = []
    const fakeCtx = {
      commands: { register(definition) { registered.push(definition); return () => {} } },
      sessions: { messageProjections: [], get() { return undefined } },
      sessionData: ctx.sessionData,
      emit: events.emit.bind(events),
      sessionPersistence: persistence,
      workspaceRegistry: registry,
      logger: { warn() {}, error() {} },
      effect(callback) { callback() },
      get(name) {
        if (name === 'sessionProjections') {
          return {
            summaryKeys: () => summaryKeys,
            getProjections(subject, keys) {
              const block = blocks[reads.length]
              reads.push({ subject, keys })
              const values = {}
              for (const key of keys ?? summaryKeys) {
                if (block !== undefined && Object.hasOwn(block.values, key)) values[key] = block.values[key]
              }
              return { asOfSeq: block?.asOfSeq ?? -1, values }
            },
          }
        }
        if (name === 'sessionProjectionCache') {
          return {
            async write(session) { writes.push(session) },
          }
        }
        return undefined
      },
    }
    apply(fakeCtx)
    const invocation = (rawInput) => ({
      commandId: 'command-1',
      agent: {
        status: 'idle',
        inbox: { nextTurn: [], nextStep: [] },
        session: {
          id: source.id,
          header: source.header,
          seq: source.events.length,
          readEvents: async () => source.events,
          deriveMessages: () => source.messages,
        },
      },
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    })

    const created = await registered[0].handler(invocation(''))
    assert.equal(created.kind, 'success')
    assert.equal(reads.length, 1)
    // Only the summary keys are asked for, so a value no row may carry cannot
    // reach the published block even when the source holds one.
    assert.equal(reads[0].keys, summaryKeys)
    assert.equal(writes.length, 1)
    const targetId = /^Target: (session-[0-9a-f-]{36})$/m.exec(created.text)[1]
    assert.equal(String(reads[0].subject.header.id), targetId)
    const stored = await readBack(persistence, targetId)
    assert.equal(writes[0].id, targetId)
    assert.deepEqual(published[0].projections, {
      kind: 'cached',
      asOfSeq: 4321,
      values: {
        title: '来自缓存 (1)',
        sessionListMetadata: { blank: false, lastPromptAt: promptAt },
      },
    })
    assert.equal(published[0].updatedAt, promptAt)
    assert.equal(published[0].blank, false)

    const attached = await registered[0].handler(invocation(`attach ${targetId}`))
    assert.equal(attached.kind, 'success')
    assert.equal(reads.length, 2)
    assert.equal(writes.length, 2)
    assert.deepEqual(published[1].projections, {
      kind: 'cached',
      asOfSeq: 4322,
      values: { sessionListMetadata: { blank: false, lastPromptAt: promptAt } },
    })
    assert.equal(published[1].updatedAt, promptAt)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failing session-list publisher leaves the clone usable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-publish-throws-'))
  try {
    const source = basicSource('session-publish-throws')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry, attached } = workspaceFor(source.id)
    const warnings = []
    const result = await createSurfaceClone(
      {
        sessionData: ctx.sessionData,
        persistence,
        workspaceRegistry: registry,
        projections: [],
        publishSession() {
          throw new Error('simulated publisher failure')
        },
        logger: { warn(message) { warnings.push(message) } },
      },
      {
        sourceId: source.id,
        sourceHeader: source.header,
        sourceEvents: source.events,
        sourceMessages: source.messages,
        now: 1_700_000_800_000,
      },
    )

    assert.equal(result.reused, false)
    assert.ok(attached.includes(result.id))
    assert.equal((await persistence.list()).length, 1)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /is attached but was not published/)
    assert.ok(warnings[0].includes(String(result.id)))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failing projection cache costs only the cached columns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-surface-clone-cache-throws-'))
  try {
    const source = basicSource('session-cache-throws')
    const ctx = await openStore(root)
    const persistence = ctx.sessionPersistence
    const { registry } = workspaceFor(source.id)
    const warnings = []
    const publications = []
    const result = await createSurfaceClone(
      {
        sessionData: ctx.sessionData,
        persistence,
        workspaceRegistry: registry,
        projections: [],
        projectionCache: {
          async write() {
            throw new Error('simulated cache failure')
          },
        },
        publishSession(header, projections) {
          publications.push({ header, projections })
        },
        logger: { warn(message) { warnings.push(message) } },
      },
      {
        sourceId: source.id,
        sourceHeader: source.header,
        sourceEvents: source.events,
        sourceMessages: source.messages,
        now: 1_700_000_900_000,
      },
    )

    assert.equal(result.reused, false)
    assert.equal(publications.length, 1)
    // Without a projection registry there is nothing to announce as a block, and
    // the row still states the header facts the host itself would state.
    assert.equal(publications[0].projections, undefined)
    assert.equal(String(publications[0].header.id), String(result.id))
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /projection cache checkpoint failed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a planned title is a log-only trailing event and survives preflight', () => {
  const source = basicSource('session-titled')
  const title = '原始会话标题 (1)'
  const plan = planOf(source, title)
  preflightPlan(plan, inspect)

  assert.equal(plan.title, title)
  const event = plan.events.at(-1)
  assert.equal(event.type, 'session/title')
  assert.deepEqual(event.data, {
    title,
    messageSeqs: [],
    source: { kind: 'user' },
  })
  assert.equal(plan.stats.outputEventCount, plan.events.length)
  assert.equal(plan.stats.synthesizedEventCount, plan.events.filter((entry) =>
    entry.type === 'turn/start' || entry.type === 'turn/end'
    || entry.type === 'step/start' || entry.type === 'step/end'
    || entry.type === 'session/title').length)
  assert.deepEqual(
    detachedSession(plan.header, plan.events).deriveMessages(),
    source.messages,
  )
})

test('fork titles increment while preserving parenthesis style', async () => {
  const { chooseCloneTitle, incrementedTitle } = await import('../lib/title.js')
  assert.equal(incrementedTitle('标题'), '标题 (1)')
  assert.equal(incrementedTitle('标题 (1)'), '标题 (2)')
  assert.equal(incrementedTitle('标题（2）'), '标题（3）')
  assert.equal(chooseCloneTitle('标题', ['标题 (1)', '标题 (2)']), '标题 (3)')
  assert.equal(chooseCloneTitle('标题 (1)', ['标题 (2)']), '标题 (3)')
  assert.equal(chooseCloneTitle(undefined, []), undefined)
})

test('planning is deterministic for one cut and changes with the cut', () => {
  const source = basicSource('session-deterministic')
  const first = planOf(source)
  const second = planOf(source)
  assert.equal(String(first.header.id), String(second.header.id))
  assert.deepEqual(
    first.events.map((event) => ({ type: event.type, data: event.data })),
    second.events.map((event) => ({ type: event.type, data: event.data })),
  )
  assert.deepEqual(foldSurface(first.events, []).nodes.length, foldSurface(second.events, []).nodes.length)

  // One turn less is a different cut, so it must not share the identity.
  const secondTurnStart = source.events.findIndex(
    (event) => event.type === 'turn/start' && event.data.turn === 2,
  )
  const earlier = capturedSource(source.id, source.header, source.events.slice(0, secondTurnStart))
  assert.notEqual(String(planOf(earlier).header.id), String(first.header.id))
})

test('the target id is a hash of the clone, not of the source log tail', () => {
  const source = basicSource('session-id-shape')
  const first = planOf(source)
  const id = String(first.header.id)
  assert.match(id, /^session-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  assert.equal(String(planOf(source).header.id), id)

  // The host records every command it runs in the source log. Such a record
  // changes the log without changing anything the clone carries, so it must not
  // move the target id: that is exactly how a second invocation at the same cut
  // used to mint a second clone.
  const tail = source.events.at(-1).time
  const recorded = capturedSource(source.id, source.header, [
    ...source.events,
    {
      type: 'command/run',
      seq: SessionSeq(source.events.length),
      time: tail + 1000,
      data: { commandId: 'cmd-1', name: 'surface-clone', args: ' ', source: { kind: 'user' } },
    },
    {
      type: 'command/done',
      seq: SessionSeq(source.events.length + 1),
      time: tail + 2000,
      data: { commandId: 'cmd-1', kind: 'success', text: `Created ${id}` },
    },
  ])
  const afterRecord = planOf(recorded)
  assert.equal(String(afterRecord.header.id), id)
  assert.deepEqual(afterRecord.events, first.events)
})

test('the clone keeps one source turn across mid-turn user messages', () => {
  const f = fixture()
  f.add('turn/start', { turn: 1 })
  f.add('step/start', { turn: 1, step: 1 })
  f.add('system/message', { turn: 1, step: 1, message: SYSTEM }, { surfaceOp: 'append' })
  f.add('user/message', USER1, { surfaceOp: 'append' })
  f.add('request/header', {
    header: { config: { provider: 'provider-a', model: 'model-a' }, tools: TOOLS },
    reason: 'initial',
  })
  f.add('assistant/message', { turn: 1, step: 1, message: ASSISTANT1, stream: [] }, { surfaceOp: 'append' })
  f.add('tool/call', { turn: 1, step: 1, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
  f.add('tool/result', { turn: 1, step: 1, message: TOOL_RESULT }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 1 })
  f.add('step/start', { turn: 1, step: 2 })
  f.add('user/message', USER2, { surfaceOp: 'append' })
  f.add('assistant/message', { turn: 1, step: 2, message: ASSISTANT2, stream: [] }, { surfaceOp: 'append' })
  f.add('step/end', { turn: 1, step: 2 })
  f.add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const header = f.header('session-turn-grouping')
  const source = {
    id: header.id,
    header,
    events: f.events,
    messages: detachedSession(header, f.events).deriveMessages(),
  }
  const plan = planOf(source)
  preflightPlan(plan, inspect)

  assert.equal(plan.events.filter((event) => event.type === 'turn/start').length, 1)
  assert.equal(plan.events.filter((event) => event.type === 'step/start').length, 2)
  const secondUser = plan.events.find(
    (event) =>
      event.type === 'user/message' &&
      event.data.content.some((block) => block.type === 'text' && block.text === 'second request'),
  )
  const step2Start = plan.events.findIndex(
    (event) => event.type === 'step/start' && event.data.step === 2,
  )
  const step2End = plan.events.findIndex(
    (event) => event.type === 'step/end' && event.data.step === 2,
  )
  const secondUserIndex = plan.events.indexOf(secondUser)
  assert.ok(step2Start >= 0 && step2End > step2Start)
  assert.ok(secondUserIndex > step2Start && secondUserIndex < step2End)
})
