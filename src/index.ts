/**
 * 导盲犬（Guide dog）—— DeepSeek Harness 的透明视觉桥接插件。
 *
 * 给纯文本模型配一条导盲犬：当请求的目标模型被宿主明确声明为纯文本
 * （provider 配置里的 `input: [text]`）且请求携带图片块时，桥接器先让配置的
 * 看图模型逐张识别图片，把图片块替换为识别文本，再通过公开的
 * `LlmRuntime.stream()` 入口重新派发请求。所选模型随后在纯文本上继续
 * 处理——不切模型、不改界面，持久会话日志保留原图。
 *
 * 诚实披露：默认情况下，桥接后的请求还会携带一条简短指令，让所选模型
 * 向用户说明哪个模型看不了图片、图片实际由哪个模型识别，因此每次桥接
 * 回答的开头都会有一行说明，而不是默默假装文本模型自己看到了图。
 *
 * 变体路由：客户端在发送前就按目录声明的模态拦截——纯文本模型下贴图
 * 直接被输入框拒绝。为此插件为每个含纯文本模型的 provider 注册一条
 * 「导盲犬变体路由」（guidedog-<原 provider>）：同一批模型，但目录声明
 * `[text, image]`，让图片能正常进入发送流程。变体的 stream 把请求委托回
 * 原 provider，`llm/stream` 监听器在委托处看到「纯文本模型 + 带图」即完成
 * 桥接。用户只需在模型选择器里选一次带（导盲犬）后缀的变体模型，
 * 选择器有记忆，之后无需再切。
 *
 * 目录刷新：用户可见的模型列表随设置文档、凭据与 provider 拓扑变化。
 * `llm/models-updated` 是最贴切的信号，但部分内核版本没有它、载荷也不
 * 一致，所以这里按事件名注册并忽略参数，同时订阅宿主真正会发出的设置
 * 文档与凭据事件（客户端模型选择器也订阅同一组），任何一次变化都会
 * 重建变体，而不是等兜底重扫。
 *
 * 原请求对象绝不被改动：loop 构建的请求按设计是深度冻结的，桥接器只
 * 构造全新副本——这是 `llm/stream` 瀑布事件文档写明的短路模式。
 *
 * 任何失败（找不到看图路由、识别调用出错、图片数超上限）都回落到
 * `next()`，由运行时内置的纯文本投影把图片替换为占位符。
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ContentBlock,
  GenerateOptions,
  ImageBlock,
  LlmAdapter,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  PreparedAdapterCall,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'

/** 图片块携带的持久化图片引用。 */
type VisionImageRef = ImageBlock['attachment']

/** 变体路由 id 前缀；宿主目录里据此识别本插件的产物。 */
const VARIANT_PREFIX = 'guidedog-'
/** 变体在 provider 与模型名上追加的后缀。 */
const VARIANT_SUFFIX = '（导盲犬）'

/**
 * 会让用户可见模型列表变化的宿主事件。
 *
 * - `llm/models-updated`：provider 自己宣告目录变化；部分内核版本没有该
 *   事件，载荷也不统一（有的带 provider，有的不带），处理器只用它当提醒。
 * - `llm/adapters-updated`：provider 拓扑变化（新增/移除路由）。
 * - `settings/document-updated`：用户改设置文档——模型列表真正写入的地方。
 * - `credentials/record-updated` / `credentials/reference-updated`：凭据变化
 *   会让目录里的 provider 从「无可用模型」变为可用（或相反）。
 *
 * 客户端模型选择器订阅的正是这一组；插件按名字注册、完全忽略参数，
 * 某个事件在旧内核上缺失时其余信号仍然生效。
 */
const CATALOG_EVENTS: readonly string[] = [
  'llm/models-updated',
  'llm/adapters-updated',
  'settings/document-updated',
  'credentials/record-updated',
  'credentials/reference-updated',
]

/** 只按事件名注册的调用面：不依赖某一代内核的事件声明。 */
interface CatalogEventHost {
  on(name: string, listener: (...args: unknown[]) => void): () => void
}

/** 插件配置，激活时从行配置校验解析。 */
export interface GuideDogConfig {
  readonly enabled: boolean
  /** 看图模型所在 provider 路由；留空 = 自动挑选。 */
  readonly visionProvider: string
  /** 看图模型 id；留空 = 自动挑选。 */
  readonly visionModel: string
  /** 单次请求最多桥接的图片数。 */
  readonly maxImages: number
  /** 并行识别调用的并发数。 */
  readonly concurrency: number
  /** 单次识别调用的 maxTokens。 */
  readonly maxTokens: number
  /** 识别提示词；每张图替换 `{index}` 与 `{total}` 占位符。 */
  readonly describePrompt: string
  /** 桥接回答是否向用户披露两模型分工。 */
  readonly disclose: boolean
  /** 披露指令；替换 `{textModel}`/`{visionModel}`/`{visionProvider}` 占位符。 */
  readonly discloseTemplate: string
}

interface VisionRoute {
  readonly provider: string
  readonly model: string
}

/** 插件激活前等待的服务。 */
export const inject: readonly string[] = ['llm']

const DEFAULT_PROMPT = '你是视觉识别引擎。用户正在与一个纯文本模型对话，你将代替它查看这张图片（第{index}张，共{total}张）。'
  + '请输出结构化识别结果：1) 图中所有可见文字尽量原样转录（报错信息、代码、路径、按钮文案优先）；'
  + '2) UI 布局、元素、颜色等视觉要素；3) 其他与任务相关的细节。直接输出识别内容，不要寒暄。'

const DEFAULT_DISCLOSE = '【视觉桥接提示】用户当前选择的模型 {textModel} 不支持图片输入；本条消息中的图片已由视觉模型 {visionModel}'
  + '（provider: {visionProvider}）代为识别。请在回答开头用一句简短自然的话向用户说明这一点'
  + '（例如："注：{textModel} 不支持图片，图片内容由 {visionModel} 识别"），然后正常回答用户的问题。本次回答说明一次即可。'

interface LoggerLike {
  debug?: (...args: unknown[]) => void
  info?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
}

function parseConfig(raw: unknown): GuideDogConfig {
  const c: Record<string, unknown> = raw !== null && typeof raw === 'object'
    ? raw as Record<string, unknown>
    : {}
  // 数值配置：空值与非法值回落默认，其余夹紧到 [min, max] 区间。
  const num = (value: unknown, fallback: number, min: number, max: number): number => {
    if (value === undefined || value === null || value === '') return fallback
    const n = Number(value)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback
  }
  // YAML 与 JSON 可能把开关写成布尔，也可能写成字符串；只有明确的假值才关闭。
  const bool = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value === 'string') return !['false', '0', 'no', 'off'].includes(value.trim().toLowerCase())
    return Boolean(value)
  }
  const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
  const prompt = text(c['describePrompt'])
  const discloseTemplate = text(c['discloseTemplate'])
  return {
    enabled: bool(c['enabled'], true),
    visionProvider: text(c['visionProvider']),
    visionModel: text(c['visionModel']),
    maxImages: num(c['maxImages'], 16, 1, 64),
    concurrency: num(c['concurrency'], 4, 1, 8),
    maxTokens: num(c['maxTokens'], 4096, 256, 32768),
    describePrompt: prompt.length > 0 ? prompt : DEFAULT_PROMPT,
    disclose: bool(c['disclose'], true),
    discloseTemplate: discloseTemplate.length > 0 ? discloseTemplate : DEFAULT_DISCLOSE,
  }
}

/** 取持久化附件 id（`sha256:…`）的短摘要。 */
function digestOf(attachmentId: string): string {
  const s = String(attachmentId)
  const body = s.startsWith('sha256:') ? s.slice('sha256:'.length) : s
  return body.slice(0, 8)
}

/**
 * 请求图片的目标预算，同时覆盖两代内核的 `ImageRequestTarget`：
 * 0.2.x 读 `maxBytes`，0.3.0 拆成硬上限 `maxImageBytes` 与偏好目标
 * `imageTargetBytes`。三个字段取同一个原图字节数，结构上同时满足两边。
 */
interface ImageTargetBudget {
  readonly width: number
  readonly height: number
  readonly maxBytes: number
  readonly maxImageBytes: number
  readonly imageTargetBytes: number
}

/**
 * 导盲犬变体适配器：目录里声明 `[text, image]`（让客户端放行贴图），
 * stream 把请求委托回原 provider——`llm/stream` 监听器在委托处看到
 * 「真实纯文本模型 + 带图」即完成识别与改写。
 *
 * 以结构化实现 `LlmAdapter`（import type 编译期擦除，运行时零依赖），
 * 不 `extends` 抽象类，保持构建产物零运行时依赖。
 */
class GuidedogVariantAdapter implements LlmAdapter {
  constructor(
    private readonly llm: LlmStreamFacade,
    private readonly originalProvider: string,
    private readonly providerName: string,
    private readonly variantProvider: string,
    private readonly models: readonly LlmModelInfo[],
  ) {}

  providerInfo(_provider: string): LlmProviderInfo {
    return { id: this.variantProvider, name: this.providerName }
  }

  providerRetryPolicy(_provider: string): ResolvedRetryPolicy | undefined {
    // 变体只是同一后端的「可看图」目录投影，重试策略应与原 provider 一致。
    return this.llm.providerRetryPolicy?.(this.originalProvider)
  }

  imageRequestPricing(_provider: string, _model: string): undefined {
    // 变体不改写图片定价：识别走看图路由，原路由按纯文本计费。
    return undefined
  }

  imageRequestTarget(
    _provider: string,
    _model: string,
    image: VisionImageRef,
  ): ImageTargetBudget {
    // 保持默认：不做适配器侧缩放，交由运行时统一归一化。
    // 三个字节字段都取原图字节数：0.2.x 只看 maxBytes，0.3.0 看另外两个。
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return this.models.map(m => ({ ...m }))
  }

  async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    // 从原 provider 解析完整模型元数据（上下文窗口、默认 maxTokens 等），
    // 仅把模态声明改写为 [text, image]——客户端据此放行贴图。
    const original = await this.llm.resolveModelInfo(this.originalProvider, model, signal)
    return { ...original, provider, inputModalities: ['text', 'image'] }
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 委托回原 provider：重新进入 `llm/stream` 瀑布，
    // 监听器在那里识别图片、改写消息、追加披露，再放行到原生适配器。
    return this.llm.stream({ ...options, provider: this.originalProvider })
  }
}

/** `ctx.llm` 上本插件用到的调用面。 */
interface LlmStreamFacade {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  listProviders(): readonly LlmProviderInfo[]
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  providerRetryPolicy?(provider: string): ResolvedRetryPolicy | undefined
  registerAdapter(providers: readonly string[], adapter: LlmAdapter): { (): void }
}

export function apply(ctx: Context, rawConfig: unknown): (() => void) | undefined {
  const config = parseConfig(rawConfig)
  if (!config.enabled) return undefined

  const llm = (ctx as unknown as { llm: LlmStreamFacade }).llm
  const log: LoggerLike = (ctx as unknown as { logger?: LoggerLike }).logger ?? console
  const tag = 'guidedog'
  /** 诊断信息只写宿主 debug 日志，不落文件、不刷 warn。 */
  const debug = (line: string): void => {
    log.debug?.(`${tag}: ${line}`)
  }

  /** 本插件自己发出的请求；监听器遇到时直接放行，防止瀑布递归。 */
  const own = new WeakSet<object>()
  /** 缓存的看图路由；`undefined` = 尚未解析，`null` = 未找到可用路由。 */
  const routeCache: { value: VisionRoute | null | undefined } = { value: undefined }
  /** 已注册的变体路由：变体 provider id -> 注销句柄与目录签名。 */
  const variantHandles = new Map<string, { dispose: () => void; signature: string }>()
  /** 是否正在执行变体扫描，防止注册自身触发的通知再次进入。 */
  let reconciling = false
  /** 扫描期间收到的刷新请求，结束后补跑一次。 */
  let reconcileQueued = false
  /** 识别结果缓存：同一附件在同一看图路由下只识别一次。 */
  const descriptionCache = new Map<string, string>()
  const DESCRIPTION_CACHE_LIMIT = 256

  const disposers: Array<() => void> = []
  disposers.push(ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => bridge(options, next)))
  /** 任何目录变更信号都丢弃看图路由缓存并重建变体。 */
  const invalidate = (reason: string): void => {
    debug(`目录变更信号 ${reason}：刷新看图路由缓存与变体`)
    routeCache.value = undefined
    void reconcileVariants()
  }
  const catalogEvents = ctx as unknown as CatalogEventHost
  for (const name of CATALOG_EVENTS) {
    try {
      disposers.push(catalogEvents.on(name, () => invalidate(name)))
    } catch (error) {
      // 旧内核可能没有该事件；其余信号仍然可用，不能因此中断激活。
      debug(`目录变更事件 ${name} 注册失败，跳过: ${String(error)}`)
    }
  }

  /** 目录签名：模型集合、名称或模态变化时重建变体适配器。 */
  function modelSignature(models: readonly LlmModelInfo[]): string {
    return JSON.stringify(models.map(m => [
      m.id,
      m.name,
      m.description ?? '',
      m.inputModalities ?? null,
      m.badge?.tone ?? '',
      m.badge === undefined ? null : m.badge.text,
    ]))
  }

  /**
   * 变体扫描：为每个含纯文本模型的 provider 注册一条 `guidedog-<id>` 变体。
   * 目录未变时跳过；目录变化时重建；provider 消失或不再含纯文本模型时移除。
   */
  async function reconcileVariants(): Promise<void> {
    if (reconciling) {
      reconcileQueued = true
      return
    }
    reconciling = true
    try {
      do {
        reconcileQueued = false
        await reconcileOnce()
      } while (reconcileQueued)
    } finally {
      reconciling = false
    }
  }

  async function reconcileOnce(): Promise<void> {
    const providers = llm.listProviders()
      .filter(p => p.id.length > 0 && !p.id.startsWith(VARIANT_PREFIX))
    debug(`扫描：发现 ${providers.length} 个 provider [${providers.map(p => p.id).join(', ')}]`)
    const desired = new Set<string>()
    for (const provider of providers) {
      const variantId = VARIANT_PREFIX + provider.id
      let models: readonly LlmModelInfo[]
      try {
        models = await llm.listModels(provider.id)
      } catch (error) {
        // 目录暂时读不到：保留已有变体，避免把可用路由误删。
        debug(`provider ${provider.id} 目录读取失败: ${String(error)}`)
        desired.add(variantId)
        continue
      }
      // 只为「明确声明纯文本」的模型建变体；视觉模型原生可贴图，
      // 未声明模态的模型按宿主约定走原生通道，不降级。
      const textOnly = models.filter(m =>
        m.inputModalities !== undefined && !m.inputModalities.includes('image'))
      if (textOnly.length === 0) {
        debug(`provider ${provider.id}：${models.length} 个模型，没有纯文本模型`)
        continue
      }
      desired.add(variantId)
      const signature = modelSignature(textOnly)
      const existing = variantHandles.get(variantId)
      if (existing !== undefined && existing.signature === signature) continue
      if (existing !== undefined) {
        try { existing.dispose() } catch { /* 已被释放 */ }
        variantHandles.delete(variantId)
      }
      const variantModels = textOnly.map(m => ({
        ...m,
        provider: variantId,
        name: `${m.name}${VARIANT_SUFFIX}`,
        inputModalities: ['text', 'image'] as readonly ModelModality[],
      }))
      const adapter = new GuidedogVariantAdapter(
        llm, provider.id, `${provider.name}${VARIANT_SUFFIX}`, variantId, variantModels)
      try {
        const handle = llm.registerAdapter([variantId], adapter as unknown as LlmAdapter)
        variantHandles.set(variantId, { dispose: handle, signature })
        log.info?.(`${tag}: 已注册变体路由 ${variantId}（${textOnly.length} 个纯文本模型）`)
      } catch (error) {
        debug(`注册变体 ${variantId} 失败: ${String(error)}`)
      }
    }
    for (const [variantId, entry] of [...variantHandles]) {
      if (desired.has(variantId)) continue
      try { entry.dispose() } catch { /* 已被释放 */ }
      variantHandles.delete(variantId)
      debug(`已移除失效变体路由 ${variantId}`)
    }
  }

  /** 兜底重试：插件激活初期 pi-ai 可能尚未注册，事件错过时按退避补扫。 */
  const pendingRetries: Array<ReturnType<typeof setTimeout>> = []
  const scheduleRetry = (delayMs: number, attempt: number): void => {
    const timer = setTimeout(() => {
      if (variantHandles.size > 0) return
      debug(`兜底重试 #${attempt}（当前已注册变体 ${variantHandles.size} 个）`)
      void reconcileVariants()
      if (attempt < 5) scheduleRetry(delayMs * 2, attempt + 1)
    }, delayMs)
    pendingRetries.push(timer)
  }

  /** 按消息顺序收集未卸载的图片块。 */
  function collectImages(messages: readonly RequestMessage[] | undefined): ContentBlock[] {
    const blocks: ContentBlock[] = []
    for (const message of messages ?? []) {
      const content = message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type === 'image' && block.offloaded !== true && block.attachment) {
          blocks.push(block)
        }
      }
    }
    return blocks
  }

  async function resolveModalities(
    provider: string,
    model: string,
    signal: AbortSignal | undefined,
  ): Promise<readonly ModelModality[] | undefined> {
    try {
      const info = await llm.resolveModelInfo(provider, model, signal)
      return info?.inputModalities
    } catch {
      return undefined
    }
  }

  /** 解析看图路由：优先显式配置，否则自动挑选。 */
  async function pickRoute(signal: AbortSignal | undefined): Promise<VisionRoute | null> {
    if (routeCache.value !== undefined) return routeCache.value
    let route: VisionRoute | null = null
    try {
      const providers = llm.listProviders()
        .filter(p => !p.id.startsWith(VARIANT_PREFIX))
        .map(p => p.id)
      // 显式配置若指向本插件自己的变体路由，忽略它：变体最终仍会委托回
      // 原 provider，拿它当看图路由会造成「纯文本模型识别图片」的递归。
      const configured = config.visionProvider.startsWith(VARIANT_PREFIX)
        ? ''
        : config.visionProvider
      if (config.visionProvider.length > 0 && configured.length === 0) {
        log.warn?.(`${tag}: visionProvider ${config.visionProvider} 是本插件的变体路由，已忽略`)
      }
      const preferred = configured.length > 0
        ? [configured, ...providers.filter(id => id !== configured)]
        : providers
      for (const provider of preferred) {
        try {
          const models = await llm.listModels(provider)
          const hit = config.visionModel.length > 0
            ? models.find(m => m.id === config.visionModel)
            : models.find(m => m.inputModalities?.includes('image'))
          if (hit?.inputModalities?.includes('image')) {
            route = { provider, model: hit.id }
            break
          }
        } catch {
          // 该 provider 的模型目录读取失败；继续尝试下一个。
        }
      }
    } catch (error) {
      log.warn?.(`${tag}: 看图路由发现失败`, error)
      route = null
    }
    if (signal?.aborted) return null
    routeCache.value = route
    return route
  }

  /** 从一次视觉调用的 chunk 流中读出文本回答。 */
  async function collectText(stream: AsyncIterable<StreamChunk>, signal: AbortSignal | undefined): Promise<string> {
    let text = ''
    let failure = ''
    for await (const chunk of stream) {
      if (signal?.aborted) throw new Error('aborted')
      if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        text += chunk.block.text ?? ''
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          failure = reason.failure?.message ?? reason.kind
        }
      }
    }
    if (failure.length > 0) throw new Error(failure)
    if (text.trim().length === 0) throw new Error('视觉识别返回了空文本')
    return text
  }

  /** 用一次视觉调用识别一张图片。 */
  async function describeOne(
    attachment: VisionImageRef,
    index: number,
    total: number,
    route: VisionRoute,
    options: GenerateOptions,
  ): Promise<string> {
    const prompt = config.describePrompt
      .replaceAll('{index}', String(index + 1))
      .replaceAll('{total}', String(total))
    const visionOptions: GenerateOptions = {
      provider: route.provider,
      model: route.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', attachment },
        ],
      }],
      maxTokens: config.maxTokens,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    }
    own.add(visionOptions)
    return collectText(llm.stream(visionOptions), options.signal)
  }

  /** 识别全部图片；任一失败即抛出，由调用方决定回落。 */
  async function describeImages(
    images: readonly ContentBlock[],
    route: VisionRoute,
    options: GenerateOptions,
  ): Promise<string[]> {
    const total = images.length
    const results: string[] = new Array<string>(total)
    let cursor = 0
    const workers = Array.from({ length: Math.min(config.concurrency, total) }, async () => {
      while (true) {
        const index = cursor++
        if (index >= total) return
        const block = images[index]
        if (block?.type !== 'image') continue
        // 同一张图在后续轮次里仍会出现在历史消息中；按「路由 + 附件 id」
        // 缓存识别结果，避免每轮重复识别同一张图（重复计费与等待）。
        const cacheKey = `${route.provider}\u0000${route.model}\u0000${String(block.attachment.attachmentId)}`
        const cached = descriptionCache.get(cacheKey)
        if (cached !== undefined) {
          results[index] = cached
          continue
        }
        const description = await describeOne(block.attachment, index, total, route, options)
        results[index] = description
        if (descriptionCache.size >= DESCRIPTION_CACHE_LIMIT) {
          const oldest = descriptionCache.keys().next().value
          if (oldest !== undefined) descriptionCache.delete(oldest)
        }
        descriptionCache.set(cacheKey, description)
      }
    })
    await Promise.all(workers)
    return results
  }

  /**
   * 构造新消息列表：被识别的图片块替换为识别文本。
   * `collectImages` 与本函数按相同顺序遍历图片块，因此第 i 条
   * 识别结果对应第 i 个未卸载的图片块。
   */
  function rewriteMessages(
    messages: readonly RequestMessage[],
    descriptions: readonly string[],
    route: VisionRoute,
  ): RequestMessage[] {
    let imageCursor = 0
    const rewritten: RequestMessage[] = []
    let changed = false
    for (const message of messages) {
      const content = message?.content
      if (!Array.isArray(content) || !content.some(b => b?.type === 'image' && b.offloaded !== true)) {
        rewritten.push(message)
        continue
      }
      const blocks: ContentBlock[] = []
      let touched = false
      for (const block of content) {
        if (block?.type === 'image' && block.offloaded !== true && block.attachment) {
          const index = imageCursor++
          const description = descriptions[index]
          if (typeof description === 'string') {
            const digest = digestOf(String(block.attachment.attachmentId))
            blocks.push({
              type: 'text',
              text: `[图片识别结果 ${index + 1}/${descriptions.length} · ${route.model} · 原图 sha256:${digest}]\n${description}`,
            })
            touched = true
            continue
          }
        }
        blocks.push(block)
      }
      if (touched) {
        changed = true
        rewritten.push({ ...message, content: blocks })
      } else {
        rewritten.push(message)
      }
    }
    return changed ? rewritten : [...messages]
  }

  /**
   * 追加到桥接请求系统提示词的披露指令，
   * 让所选模型向用户说明图片实际由谁识别。
   */
  function disclosureNote(route: VisionRoute, options: GenerateOptions): string {
    return config.discloseTemplate
      .replaceAll('{textModel}', options.model)
      .replaceAll('{visionModel}', route.model)
      .replaceAll('{visionProvider}', route.provider)
  }

  /**
   * 把披露提示追加到开头连续的 system 消息里（取最后一条，确保排在主系统
   * 提示之后）。没有 system 消息时返回 undefined，由调用方回落到
   * `options.system`。
   */
  function appendDisclosure(
    messages: readonly RequestMessage[],
    note: string,
  ): RequestMessage[] | undefined {
    let last = -1
    for (let index = 0; index < messages.length; index++) {
      if (messages[index]?.role !== 'system') break
      last = index
    }
    if (last < 0) return undefined
    const next = [...messages]
    const message = next[last]
    if (message === undefined) return undefined
    next[last] = { ...message, content: [...message.content, { type: 'text', text: note }] }
    return next
  }

  async function* bridge(
    options: GenerateOptions,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncGenerator<StreamChunk, void, undefined> {
    if (own.has(options)) { yield* next(); return }
    if (options === null || typeof options !== 'object') { yield* next(); return }
    const images = collectImages(options.messages)
    if (images.length === 0) { yield* next(); return }
    if (images.length > config.maxImages) {
      log.warn?.(`${tag}: ${images.length} 张图片超过上限 ${config.maxImages}，回落到内置投影`)
      yield* next(); return
    }
    const modalities = await resolveModalities(options.provider, options.model, options.signal)
    if (modalities === undefined || modalities.includes('image')) { yield* next(); return }
    if (options.signal?.aborted) { yield* next(); return }
    const route = await pickRoute(options.signal)
    if (route === null) {
      log.warn?.(`${tag}: 未找到声明图片输入的模型，回落到内置投影`)
      yield* next(); return
    }
    let descriptions: string[]
    try {
      descriptions = await describeImages(images, route, options)
    } catch (error) {
      log.warn?.(`${tag}: 视觉识别失败，回落到内置投影`, error)
      yield* next(); return
    }
    if (options.signal?.aborted) { yield* next(); return }
    const messages = rewriteMessages(options.messages, descriptions, route)
    const bridged: GenerateOptions = { ...options, messages }
    if (config.disclose) {
      const note = disclosureNote(route, options)
      const withNote = appendDisclosure(messages, note)
      if (withNote === undefined) {
        bridged.system = (options.system ?? '').length === 0 ? note : `${options.system}\n\n${note}`
      } else {
        bridged.messages = withNote
      }
    }
    own.add(bridged)
    log.info?.(`${tag}: 已桥接 ${images.length} 张图片，识别路由 ${route.provider}/${route.model}，目标模型 ${options.provider}/${options.model}`)
    yield* llm.stream(bridged)
  }

  // 启动：立即扫描一次变体（pi-ai 若尚未注册，拓扑事件与兜底重试会再触发）。
  debug(`插件激活，配置: visionProvider=${config.visionProvider || '(自动)'} visionModel=${config.visionModel || '(自动)'} disclose=${config.disclose}`)
  void reconcileVariants()
  scheduleRetry(2000, 1)

  return () => {
    for (const timer of pendingRetries) clearTimeout(timer)
    pendingRetries.length = 0
    for (const dispose of disposers) {
      try { dispose() } catch { /* 已被释放 */ }
    }
    for (const entry of variantHandles.values()) {
      try { entry.dispose() } catch { /* 已被释放 */ }
    }
    variantHandles.clear()
    descriptionCache.clear()
    debug('插件已卸载')
  }
}
