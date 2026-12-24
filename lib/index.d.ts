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
import type { Context } from '@deepseek-ai/cordis';
/** 插件配置，激活时从行配置校验解析。 */
export interface GuideDogConfig {
    readonly enabled: boolean;
    /** 看图模型所在 provider 路由；留空 = 自动挑选。 */
    readonly visionProvider: string;
    /** 看图模型 id；留空 = 自动挑选。 */
    readonly visionModel: string;
    /** 单次请求最多桥接的图片数。 */
    readonly maxImages: number;
    /** 并行识别调用的并发数。 */
    readonly concurrency: number;
    /** 单次识别调用的 maxTokens。 */
    readonly maxTokens: number;
    /** 识别提示词；每张图替换 `{index}` 与 `{total}` 占位符。 */
    readonly describePrompt: string;
    /** 桥接回答是否向用户披露两模型分工。 */
    readonly disclose: boolean;
    /** 披露指令；替换 `{textModel}`/`{visionModel}`/`{visionProvider}` 占位符。 */
    readonly discloseTemplate: string;
}
/** 插件激活前等待的服务。 */
export declare const inject: readonly string[];
export declare function apply(ctx: Context, rawConfig: unknown): (() => void) | undefined;
