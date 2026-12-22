<div align="center">

<img src="icon.svg" width="96" alt="导盲犬 logo">

# 导盲犬（Guide dog）

**给 DeepSeek Harness（DSH）纯文本模型配的导盲犬——而且它会如实说明图是谁看的。**

[English](README.md) · [简体中文](README.zh.md)

[![npm](https://img.shields.io/npm/v/dsh-guidedog)](https://www.npmjs.com/package/dsh-guidedog)
[![license](https://img.shields.io/npm/l/dsh-guidedog)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-4f9cf9)](https://github.com/deepseek-ai/deepseek-harness)

</div>

## 问题

你惯用的文本模型快、便宜、推理强——但你一贴截图它就「瞎」了：要么后端直接拒收图片，要么图片被悄悄降级成 `[image omitted …]`。常见的解法全是妥协：

- **手动切模型**：每次带图就切到视觉模型，问完再切回来；
- **为看图买一个多模态订阅**，其实你根本不想换主力模型；
- **把截图发给第三方的云视觉服务**。

## 导盲犬做了什么

为纯文本模型补上视觉能力：在模型选择器里选一次**导盲犬变体**，贴图、提问。图片先由看图模型逐张识别，所选文本模型再拿识别结果作答。每次桥接的回答开头都有一行说明：

> 注：GLM-5.3 不支持图片，图片内容由 DeepSeek-V4.1-Flash 识别。

然后正常作答，仿佛什么都没发生：

```
你贴图 + 提问（导盲犬变体保持选中）
        │
        ▼   llm/stream 瀑布拦截
┌──────────────────────────────────────────┐
│ 1. 所选模型被明确声明为纯文本，且请求含图   │
│ 2. 先由你的看图模型逐张识别                │
│    （走你自己配置的服务商/本地代理）        │
│ 3. 图片块 → [图片识别结果] 文本块          │
│ 4. 披露提示注入系统提示词                  │
│ 5. 改写后的请求继续发给所选模型            │
└──────────────────────────────────────────┘
        │
        ▼
你的文本模型拿着识别内容作答 —— 并说明图是谁看的
```

- **不必每条消息切模型**：选一次导盲犬变体，选择器会记住，后续轮次都在它上面；
- **不额外引入服务**：视觉路由完全是你自己配置的服务商——本地代理、自建端点、任何 OpenAI 兼容后端。图片只走你本来就配置好的通道；
- **默认诚实**：插件会指示所选模型在每次桥接回答中披露一次两模型分工（`disclose: true`）。想要静默改一行配置即可，但默认是透明——回答永远不会假装文本模型自己看到了图；
- **会话日志保留原图**：缩略图、历史、附件全部不动，只有发往模型的请求携带识别文本；
- **每张图只识别一次**：同一附件在同一视觉路由下只识别一次；它会在后续轮次的历史里反复出现，但不会重复调用、重复计费；
- **优雅降级**：找不到看图模型、识别失败、图片超上限——回落到 DSH 内置的纯文本投影，什么都不坏。

## 为什么需要一个「变体」？

DSH 客户端在发送前就按目录声明的模态拦截：纯文本模型下贴图会被输入框直接拒绝，请求根本到不了插件。所以导盲犬为每个含纯文本模型的 provider 注册一条**变体路由**：

- 变体列出同一批模型，但目录声明 `input: [text, image]`，客户端因此放行贴图；
- 选中变体只改变客户端使用的目录条目，请求仍会委托回原 provider；
- 变体模型名带 **`（导盲犬）`** 后缀。在模型选择器里选 `deepseek-flash（导盲犬）`，而不是 `deepseek-flash`。

这就是唯一的一次性步骤，选择器会记住这个选择。

## 前提

1. **给要桥接的模型声明纯文本**。导盲犬只对宿主*明确声明*为纯文本的模型激活（未知模态一律走原生通道，这是安全默认）。在 pi-ai provider 配置里：

   ```yaml
   - id: my-text-model
     input: [text]
   ```

2. **任意 provider 的目录里至少有一个看图模型**：

   ```yaml
   - id: my-vision-model
     input: [text, image]
   ```

   `visionProvider`/`visionModel` 留空即自动挑选第一个声明了 image 输入的模型，也可以显式固定路由。

3. **DSH 0.2.2-rc.5 及更新版本（含 0.3.0）**、**Node.js 24.9+**。两代内核都构建并测试：0.3.0-rc.4 为开发基线，0.2.2-rc.5 为兼容基线。

## 安装

在 DSH 的 **插件** 页 → **添加插件** 输入 `dsh-guidedog`，或：

```sh
dsh plugin --profile <profile> add dsh-guidedog
```

如果宿主提示需要重启 profile，按提示重启即可。

## 配置

改 profile 的 `cordis.patch.yml` 里 `guidedog` 行：

```yaml
- insert:
    - id: guidedog
      name: dsh-guidedog
      config:
        enabled: true
        visionProvider: ''
        visionModel: ''
        maxImages: 16
        concurrency: 4
        maxTokens: 4096
        disclose: true
```

| 键 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `visionProvider` | *自动* | 看图模型所在 provider 路由 |
| `visionModel` | *自动* | 看图模型 id；留空自动选第一个声明 image 的模型 |
| `maxImages` | `16` | 单次请求最多桥接的图片数；超过则回落 |
| `concurrency` | `4` | 并行识别调用数 |
| `maxTokens` | `4096` | 单次识别调用的 maxTokens |
| `describePrompt` | 内置 | 识别提示词；每张图替换 `{index}`/`{total}` |
| `disclose` | `true` | 桥接回答是否披露两模型分工 |
| `discloseTemplate` | 内置 | 披露指令；替换 `{textModel}`/`{visionModel}`/`{visionProvider}` |

内置提示词是中文的；如果你的模型主要用英文回答，可把 `describePrompt` 与 `discloseTemplate` 换成英文。

## 隐私、费用与限制

- **图片会发往你配置的看图服务商。** 如果那是第三方 API，图片就会离开本机发到该 API；导盲犬不额外引入任何服务。
- **识别调用是会计费的模型调用。** 每张新图会向视觉路由发一次识别请求，随后所选文本模型只收到文本。识别结果有缓存，同一附件在后续轮次不会重复计费；插件重启后缓存清空。
- **识别是尽力而为。** OCR 与界面细节取决于看图模型。任一图片识别失败时，整个请求回落到 `[image omitted …]` 占位符，而不是把图片发给纯文本模型。
- **桥接是保守的。** 只桥接明确声明为纯文本的模型；模态未知的模型不碰。
- **工具调用与历史完整保留。** 只有图片块被替换，原始会话记录不修改。

## 工作原理（写给好奇的人）

导盲犬监听 `llm/stream` 瀑布——DSH 包裹每次流式模型调用的官方扩展点。loop 构建的请求按设计是深度冻结的（可重放性来自会话日志），所以桥接器从不改动原对象：它读取冻结请求，构造一份新副本，把图片块替换为识别文本、把披露提示追加进系统提示词，再通过公开的 `LlmRuntime.stream()` 入口重新派发——这是文档写明的短路模式。插件重发的请求用 WeakSet 标记，再次进入瀑布时直接放行，因此不会递归。识别调用继承原请求的 `AbortSignal` 与会话身份。

变体适配器是结构化的 `LlmAdapter` 实现，零运行时依赖：所有 DSH 类型都用 `import type` 导入，编译时擦除。

## 开发

```sh
pnpm install
pnpm build                 # 严格 TypeScript，输出 lib/
pnpm test                  # 先构建，再跑 node:test
npm pack --dry-run         # 查看实际发布文件清单
```

`lib/` 已提交到仓库，因此可以直接从 GitHub 安装。改完源码提交前请先跑 `pnpm build`；CI 也会校验提交的构建与 `src/` 一致。

## 许可证

MIT © 2026 Li Xifan
