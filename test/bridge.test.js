/**
 * Behaviour tests for the built plugin, run with `node --test`.
 *
 * The harness below is a deliberately small stand-in for the real
 * `LlmRuntime`: it reproduces the two contracts the plugin depends on —
 * `llm/stream` is a waterfall whose `next()` reaches the adapter, and
 * `listProviders`/`listModels`/`resolveModelInfo` dispatch to registered
 * adapters. It is not a substitute for installing the plugin into DSH.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../lib/index.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function image(attachmentId = 'sha256:' + 'a'.repeat(64)) {
  return {
    type: 'image',
    attachment: {
      attachmentId,
      mediaType: 'image/png',
      bytes: 128,
      width: 8,
      height: 8,
    },
  }
}

function makeHarness() {
  const listeners = new Map()
  const adapters = new Map()
  const nativeCalls = []
  const visionCalls = []
  let providers = [
    { id: 'text', name: 'Text Provider' },
    { id: 'eyes', name: 'Eyes Provider' },
  ]
  const catalog = {
    text: [
      { provider: 'text', id: 'smart', name: 'Smart', inputModalities: ['text'] },
      { provider: 'text', id: 'unknown', name: 'Unknown' },
    ],
    eyes: [
      { provider: 'eyes', id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] },
    ],
  }

  function emit(name, ...args) {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
  }

  async function* nativeStream(options) {
    if (adapters.has(options.provider)) {
      yield* adapters.get(options.provider).stream(options)
      return
    }
    nativeCalls.push(options)
    if (options.provider === 'eyes') {
      visionCalls.push(options)
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'A screenshot with an error dialog.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'final answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const llm = {
    listProviders() {
      return providers.map(provider => ({ ...provider }))
    },
    async listModels(provider) {
      const adapter = adapters.get(provider)
      if (adapter !== undefined) return adapter.listModels(provider)
      const models = catalog[provider]
      if (models === undefined) throw new Error(`no provider ${provider}`)
      return models.map(model => ({
        ...model,
        ...model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] },
      }))
    },
    async resolveModelInfo(provider, model, signal) {
      const adapter = adapters.get(provider)
      if (adapter !== undefined) return adapter.resolveModel(provider, model, signal)
      const hit = (catalog[provider] ?? []).find(candidate => candidate.id === model)
      if (hit === undefined) throw new Error(`unknown model ${provider}/${model}`)
      return {
        ...hit,
        ...hit.inputModalities === undefined ? {} : { inputModalities: [...hit.inputModalities] },
      }
    },
    providerRetryPolicy() {
      return undefined
    },
    registerAdapter(routes, adapter) {
      for (const route of routes) {
        if (adapters.has(route)) throw new Error(`duplicate adapter ${route}`)
        const info = adapter.providerInfo(route)
        if (info.id !== route) throw new Error(`bad providerInfo for ${route}`)
        adapters.set(route, adapter)
      }
      emit('llm/adapters-updated')
      return () => {
        for (const route of routes) adapters.delete(route)
        emit('llm/adapters-updated')
      }
    },
    stream(options) {
      // Outermost-first waterfall, mirroring cordis: each listener receives
      // the same options object and a next() that runs the inner chain.
      let next = () => nativeStream(options)
      for (const listener of [...(listeners.get('llm/stream') ?? [])].reverse()) {
        const inner = next
        next = () => listener(options, inner)
      }
      return next()
    },
  }

  const ctx = {
    on(name, listener) {
      const hooks = listeners.get(name) ?? []
      hooks.push(listener)
      listeners.set(name, hooks)
      return () => {
        const index = hooks.indexOf(listener)
        if (index >= 0) hooks.splice(index, 1)
      }
    },
    logger: { debug() {}, info() {}, warn() {} },
    llm,
  }

  return {
    ctx,
    llm,
    adapters,
    nativeCalls,
    visionCalls,
    catalog,
    providers,
    emit,
    setProviders(next) { providers = next },
    listeners,
  }
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function textOf(chunks) {
  return chunks
    .filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
    .map(chunk => chunk.block.text)
    .join('')
}

function request(provider, content, extra = {}) {
  return {
    provider,
    model: 'smart',
    messages: [{ role: 'user', content }],
    ...extra,
  }
}

test('registers a guide-dog variant for text-only models only', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  assert.deepEqual([...harness.adapters.keys()], ['guidedog-text'])
  const models = await harness.llm.listModels('guidedog-text')
  assert.deepEqual(models.map(model => model.id), ['smart'])
  assert.deepEqual([...models[0].inputModalities], ['text', 'image'])
  assert.match(models[0].name, /导盲犬/)
  dispose()
})

test('bridges images through the vision route and discloses the split', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  const original = request('guidedog-text', [{ type: 'text', text: 'read this' }, image()])
  original.messages.unshift({
    role: 'system',
    content: [{ type: 'text', text: 'MAIN SYSTEM PROMPT' }],
  })
  const chunks = await collect(harness.llm.stream(original))

  assert.equal(textOf(chunks), 'final answer')
  assert.equal(harness.visionCalls.length, 1)
  assert.equal(harness.visionCalls[0].provider, 'eyes')
  assert.equal(harness.visionCalls[0].model, 'vision')

  assert.equal(harness.nativeCalls.length, 2)
  const finalCalls = harness.nativeCalls.filter(call => call.provider === 'text')
  assert.equal(finalCalls.length, 1)
  const final = finalCalls[0]
  assert.equal(final.provider, 'text')
  assert.equal(final.model, 'smart')
  assert.ok(final.messages.every(message => message.content.every(block => block.type !== 'image')))

  const descriptionBlock = final.messages[1].content.find(block =>
    block.type === 'text' && block.text.startsWith('[图片识别结果'))
  assert.ok(descriptionBlock)
  assert.match(descriptionBlock.text, /\[图片识别结果 1\/1 · vision · 原图 sha256:aaaaaaaa\]/)
  assert.match(descriptionBlock.text, /A screenshot with an error dialog\./)

  const systemMessage = final.messages[0]
  assert.equal(systemMessage.role, 'system')
  assert.equal(systemMessage.content[0].text, 'MAIN SYSTEM PROMPT')
  const disclosure = systemMessage.content.at(-1)
  assert.equal(disclosure.type, 'text')
  assert.match(disclosure.text, /视觉桥接提示/)
  assert.match(disclosure.text, /smart/)
  assert.match(disclosure.text, /vision/)
  assert.equal(final.system, undefined)

  // The frozen original request is never mutated.
  assert.equal(original.messages[1].content[1].type, 'image')
  dispose()
})

test('falls back to options.system when the request has no system message', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  await collect(harness.llm.stream(request('guidedog-text', [image()], { system: 'ONE-SHOT SYSTEM' })))
  const final = harness.nativeCalls.find(call => call.provider === 'text')
  assert.ok(final)
  assert.match(final.system, /^ONE-SHOT SYSTEM\n\n【视觉桥接提示】/)
  dispose()
})

test('disclose: false leaves the system prompt untouched', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, { disclose: 'false' })
  await tick()

  const original = request('guidedog-text', [image()])
  original.messages.unshift({ role: 'system', content: [{ type: 'text', text: 'MAIN SYSTEM PROMPT' }] })
  await collect(harness.llm.stream(original))
  const final = harness.nativeCalls.find(call => call.provider === 'text')
  assert.ok(final)
  assert.equal(final.system, undefined)
  assert.deepEqual(final.messages[0].content.map(block => block.text), ['MAIN SYSTEM PROMPT'])
  dispose()
})

test('reuses a cached description for the same attachment', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  const first = request('guidedog-text', [image()])
  await collect(harness.llm.stream(first))
  const second = request('guidedog-text', [{ type: 'text', text: 'again' }, image()])
  await collect(harness.llm.stream(second))

  assert.equal(harness.visionCalls.length, 1)
  assert.equal(harness.nativeCalls.filter(call => call.provider === 'text').length, 2)
  dispose()
})

test('falls back to the runtime projection when no vision route exists', async () => {
  const harness = makeHarness()
  harness.setProviders([{ id: 'text', name: 'Text Provider' }])
  delete harness.catalog.eyes
  const dispose = apply(harness.ctx, {})
  await tick()

  const chunks = await collect(harness.llm.stream(request('guidedog-text', [image()])))
  assert.equal(textOf(chunks), 'final answer')
  assert.equal(harness.visionCalls.length, 0)
  assert.equal(harness.nativeCalls.length, 1)
  assert.equal(harness.nativeCalls[0].provider, 'text')
  assert.equal(harness.nativeCalls[0].messages[0].content[0].type, 'image')
  dispose()
})

test('honours maxImages and passes the request through above the cap', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, { maxImages: 1 })
  await tick()

  await collect(harness.llm.stream(request('guidedog-text', [image('sha256:' + 'b'.repeat(64)), image('sha256:' + 'c'.repeat(64))])))
  assert.equal(harness.visionCalls.length, 0)
  assert.equal(harness.nativeCalls.length, 1)
  dispose()
})

test('enabled: false disables the plugin entirely', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, { enabled: 'false' })
  assert.equal(dispose, undefined)
  assert.equal(harness.adapters.size, 0)
  assert.equal(harness.listeners.get('llm/stream'), undefined)
})

test('rebuilds a variant when the provider catalog changes', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  harness.catalog.text.push({ provider: 'text', id: 'smart-2', name: 'Smart 2', inputModalities: ['text'] })
  harness.emit('llm/models-updated')
  await tick()
  await tick()

  const models = await harness.llm.listModels('guidedog-text')
  assert.deepEqual(models.map(model => model.id), ['smart', 'smart-2'])
  dispose()
})

test('refreshes a variant when a settings document changes the model list', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  // The user edits the model list in settings; the host announces the document
  // revision, not `llm/models-updated`.
  harness.catalog.text.push({ provider: 'text', id: 'smart-2', name: 'Smart 2', inputModalities: ['text'] })
  harness.emit('settings/document-updated', 'llm-pi-ai', 3)
  await tick()
  await tick()

  const models = await harness.llm.listModels('guidedog-text')
  assert.deepEqual(models.map(model => model.id), ['smart', 'smart-2'])
  dispose()
})

test('tolerates catalog events with unexpected payloads and refreshes anyway', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()

  // Kernels differ on the `llm/models-updated` payload: none, a provider id,
  // or an object. All of them must act as a refresh signal.
  harness.catalog.text.push({ provider: 'text', id: 'smart-2', name: 'Smart 2', inputModalities: ['text'] })
  harness.emit('llm/models-updated', { provider: 'text', models: [] }, 'extra')
  await tick()
  await tick()

  const models = await harness.llm.listModels('guidedog-text')
  assert.deepEqual(models.map(model => model.id), ['smart', 'smart-2'])

  // Credentials changed: the same provider's models may become usable.
  harness.catalog.text.push({ provider: 'text', id: 'smart-3', name: 'Smart 3', inputModalities: ['text'] })
  harness.emit('credentials/record-updated', 'credential:default')
  await tick()
  await tick()

  assert.deepEqual(
    (await harness.llm.listModels('guidedog-text')).map(model => model.id),
    ['smart', 'smart-2', 'smart-3'],
  )
  dispose()
})

test('removes the variant when the catalog loses every text-only model', async () => {
  const harness = makeHarness()
  const dispose = apply(harness.ctx, {})
  await tick()
  assert.ok(harness.adapters.has('guidedog-text'))

  harness.catalog.text = [
    { provider: 'text', id: 'talk-vision', name: 'Talk Vision', inputModalities: ['text', 'image'] },
  ]
  harness.emit('settings/document-updated', 'llm-pi-ai', 4)
  await tick()
  await tick()

  assert.equal(harness.adapters.has('guidedog-text'), false)
  dispose()
})
