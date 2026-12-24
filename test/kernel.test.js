/**
 * Integration tests against the real DSH kernel (`@deepseek-ai/dsh-llm` 0.3.0
 * on cordis 4.2), run with `node --test`.
 *
 * `bridge.test.js` exercises the plugin against a hand-rolled stand-in for
 * `LlmRuntime`. This file boots the published runtime itself, so the contracts
 * the plugin relies on are the kernel's own: adapter registration and
 * validation, the `llm/stream` waterfall, `llm/adapters-updated`,
 * `prepareCall`, resolved-model metadata, and the 0.3.0 `ImageRequestTarget`
 * budget contract.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'

import { apply } from '../lib/index.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/** Let the plugin's asynchronous reconcile (and any queued rerun) settle. */
async function settle() {
  for (let i = 0; i < 8; i++) await tick()
}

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

/** Minimal native adapter: a fixed catalog plus a fixed text reply. */
class FakeAdapter extends LlmAdapter {
  constructor(models, reply, contextWindow) {
    super()
    this.models = models
    this.reply = reply
    this.contextWindow = contextWindow
    this.calls = []
  }

  providerInfo(provider) {
    return { id: provider, name: `${provider} provider` }
  }

  async listModels() {
    return this.models.map(model => ({ ...model }))
  }

  async resolveModel(provider, model) {
    const hit = this.models.find(candidate => candidate.id === model)
    if (hit === undefined) throw new Error(`unknown model ${provider}/${model}`)
    return {
      ...hit,
      provider,
      ...(this.contextWindow === undefined ? {} : { context: { contextWindow: this.contextWindow } }),
    }
  }

  async *stream(options) {
    this.calls.push(options)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: this.reply } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function textModel(provider, id) {
  return { provider, id, name: `Text ${id}`, inputModalities: ['text'] }
}

/** Boot the real runtime, register the native providers, then the plugin. */
async function bootKernel() {
  const ctx = new Context()
  ctx.plugin(LlmRuntime)
  await tick()
  assert.equal(typeof ctx.llm?.stream, 'function', 'kernel provides ctx.llm')

  const text = new FakeAdapter([textModel('text', 'smart')], 'final answer', 128000)
  const eyes = new FakeAdapter([
    { provider: 'eyes', id: 'vision', name: 'Vision', inputModalities: ['text', 'image'] },
  ], 'A screenshot with an error dialog.')

  ctx.llm.registerAdapter(['text'], text)
  ctx.llm.registerAdapter(['eyes'], eyes)

  const dispose = apply(ctx, {})
  await settle()

  return { ctx, text, eyes, dispose }
}

function request(provider, content, extra = {}) {
  return {
    provider,
    model: 'smart',
    messages: [{ role: 'user', content }],
    ...extra,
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

test('kernel: variant route advertises the text-only models as image-capable', async () => {
  const { ctx, dispose } = await bootKernel()

  assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), ['text', 'eyes', 'guidedog-text'])

  const models = await ctx.llm.listModels('guidedog-text')
  assert.deepEqual(models.map(model => model.id), ['smart'])
  assert.deepEqual([...models[0].inputModalities], ['text', 'image'])
  assert.match(models[0].name, /导盲犬/)

  // Metadata still comes from the original provider on the real resolve path.
  const resolved = await ctx.llm.resolveModelInfo('guidedog-text', 'smart')
  assert.equal(resolved.provider, 'guidedog-text')
  assert.equal(resolved.id, 'smart')
  assert.equal(resolved.context.contextWindow, 128000)
  assert.deepEqual([...resolved.inputModalities], ['text', 'image'])

  // The variant declares the original route's retry policy.
  assert.deepEqual(ctx.llm.providerRetryPolicy('guidedog-text'), ctx.llm.providerRetryPolicy('text'))

  // Request-image budget: 0.2.x reads `maxBytes`, 0.3.0 reads the two newer
  // fields. The variant reports all three at the same original byte count, so
  // one adapter serves both kernels.
  const target = ctx.llm.imageRequestTarget('guidedog-text', 'smart', image().attachment)
  assert.deepEqual(target, {
    width: 8,
    height: 8,
    maxBytes: 128,
    maxImageBytes: 128,
    imageTargetBytes: 128,
  })
  assert.equal(ctx.llm.imageRequestPricing('guidedog-text', 'smart'), undefined)

  dispose()
})

test('kernel: bridges images through the real llm/stream waterfall', async () => {
  const { ctx, text, eyes, dispose } = await bootKernel()

  const original = request('guidedog-text', [{ type: 'text', text: 'read this' }, image()])
  original.messages.unshift({ role: 'system', content: [{ type: 'text', text: 'MAIN SYSTEM PROMPT' }] })
  const chunks = await collect(ctx.llm.stream(original))

  assert.equal(textOf(chunks), 'final answer')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })

  assert.equal(eyes.calls.length, 1)
  assert.equal(eyes.calls[0].provider, 'eyes')
  assert.equal(eyes.calls[0].model, 'vision')

  const finalCalls = text.calls.filter(call => call.provider === 'text')
  assert.equal(finalCalls.length, 1)
  const final = finalCalls[0]
  assert.ok(final.messages.every(message => message.content.every(block => block.type !== 'image')))

  const description = final.messages[1].content.find(block =>
    block.type === 'text' && block.text.startsWith('[图片识别结果'))
  assert.ok(description)
  assert.match(description.text, /\[图片识别结果 1\/1 · vision · 原图 sha256:aaaaaaaa\]/)
  assert.match(description.text, /A screenshot with an error dialog\./)

  const systemMessage = final.messages[0]
  assert.equal(systemMessage.role, 'system')
  assert.equal(systemMessage.content[0].text, 'MAIN SYSTEM PROMPT')
  assert.match(systemMessage.content.at(-1).text, /视觉桥接提示/)
  assert.equal(final.system, undefined)

  // The kernel-owned request object is never mutated.
  assert.equal(original.messages[1].content[1].type, 'image')

  dispose()
})

test('kernel: bridges a prepared call through prepareCall', async () => {
  const { ctx, text, eyes, dispose } = await bootKernel()

  const original = request('guidedog-text', [image()])
  const prepared = await ctx.llm.prepareCall(original)
  assert.equal(prepared.config.provider, 'guidedog-text')
  assert.equal(prepared.config.model, 'smart')

  const chunks = await collect(prepared.stream({ ...original, ...prepared.config }))
  assert.equal(textOf(chunks), 'final answer')
  assert.equal(eyes.calls.length, 1)

  const final = text.calls.find(call => call.provider === 'text')
  assert.ok(final)
  // No system message in this request: the disclosure joins `options.system`.
  assert.match(final.system, /^【视觉桥接提示】/)
  assert.equal(eyes.calls[0].model, 'vision')

  dispose()
})

test('kernel: picks up a provider registered after activation', async () => {
  const { ctx, text, eyes, dispose } = await bootKernel()

  const late = new FakeAdapter([textModel('late', 'late-model')], 'late answer')
  ctx.llm.registerAdapter(['late'], late)
  await settle()

  assert.ok(ctx.llm.listProviders().some(provider => provider.id === 'guidedog-late'))
  const models = await ctx.llm.listModels('guidedog-late')
  assert.deepEqual(models.map(model => model.id), ['late-model'])
  assert.deepEqual([...models[0].inputModalities], ['text', 'image'])

  const chunks = await collect(ctx.llm.stream({
    provider: 'guidedog-late',
    model: 'late-model',
    messages: [{ role: 'user', content: [image()] }],
  }))
  assert.equal(textOf(chunks), 'late answer')
  assert.equal(eyes.calls.length, 1)

  const final = late.calls.find(call => call.provider === 'late')
  assert.ok(final)
  assert.ok(final.messages.every(message => message.content.every(block => block.type !== 'image')))
  assert.match(final.system, /^【视觉桥接提示】/)
  assert.equal(text.calls.length, 0)

  dispose()
})

test('kernel: releases every variant route on dispose', async () => {
  const { ctx, eyes, dispose } = await bootKernel()

  assert.ok(ctx.llm.listProviders().some(provider => provider.id === 'guidedog-text'))
  dispose()
  await settle()

  assert.deepEqual(ctx.llm.listProviders().map(provider => provider.id), ['text', 'eyes'])
  const chunks = await collect(ctx.llm.stream(request('guidedog-text', [image()])))
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'NO_ADAPTER')
  assert.equal(eyes.calls.length, 0)
})

test('kernel: a native text-only route is bridged once it carries images', async () => {
  const { ctx, text, eyes, dispose } = await bootKernel()

  const chunks = await collect(ctx.llm.stream(request('text', [{ type: 'text', text: 'hi' }, image()])))
  assert.equal(textOf(chunks), 'final answer')
  assert.equal(eyes.calls.length, 1)

  const final = text.calls.find(call => call.provider === 'text')
  assert.ok(final)
  assert.ok(final.messages.every(message => message.content.every(block => block.type !== 'image')))
  assert.match(final.system, /^【视觉桥接提示】/)

  dispose()
})

test('kernel: a models-updated announcement refreshes the variant catalog', async () => {
  const { ctx, text, eyes, dispose } = await bootKernel()

  text.models.push(textModel('text', 'smart-2'))
  ctx.emit('llm/models-updated', 'text')
  await settle()

  assert.equal(ctx.llm.listProviders().filter(provider => provider.id === 'guidedog-text').length, 1)
  assert.deepEqual(
    (await ctx.llm.listModels('guidedog-text')).map(model => model.id),
    ['smart', 'smart-2'],
  )

  // The rebuilt variant still routes through the real waterfall.
  const chunks = await collect(ctx.llm.stream(request('guidedog-text', [image()], { model: 'smart-2' })))
  assert.equal(textOf(chunks), 'final answer')
  assert.equal(eyes.calls.length, 1)
  const final = text.calls.find(call => call.provider === 'text' && call.model === 'smart-2')
  assert.ok(final)
  assert.ok(final.messages.every(message => message.content.every(block => block.type !== 'image')))

  dispose()
})

test('kernel: a settings document update refreshes variants without models-updated', async () => {
  const { ctx, text, dispose } = await bootKernel()

  // The host announces a settings revision when the user edits the model list;
  // no `llm/models-updated` is emitted on that path.
  text.models.push(textModel('text', 'smart-2'))
  ctx.emit('settings/document-updated', 'llm-pi-ai', 2)
  await settle()

  assert.deepEqual(
    (await ctx.llm.listModels('guidedog-text')).map(model => model.id),
    ['smart', 'smart-2'],
  )
  dispose()
})

test('kernel: a payload-less catalog signal refreshes and can prune the variant', async () => {
  const { ctx, text, dispose } = await bootKernel()

  // Older kernels may emit `llm/models-updated` with no provider argument.
  text.models.push(textModel('text', 'smart-2'))
  ctx.emit('llm/models-updated')
  await settle()
  assert.deepEqual(
    (await ctx.llm.listModels('guidedog-text')).map(model => model.id),
    ['smart', 'smart-2'],
  )

  // No text-only model left: the variant route must be withdrawn.
  text.models = [
    { provider: 'text', id: 'smart-vision', name: 'Smart Vision', inputModalities: ['text', 'image'] },
  ]
  ctx.emit('settings/document-updated', 'llm-pi-ai', 3)
  await settle()
  assert.equal(ctx.llm.listProviders().some(provider => provider.id === 'guidedog-text'), false)

  const chunks = await collect(ctx.llm.stream(request('guidedog-text', [image()])))
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.code, 'NO_ADAPTER')

  dispose()
})
