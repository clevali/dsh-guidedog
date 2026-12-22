# 变更日志

## 1.1.0（未发布）

- **兼容 DSH 0.3.0 内核**：构建基线升级到 `@deepseek-ai/dsh-llm` 0.3.0-rc.4 与 `@deepseek-ai/cordis` 4.2.1，同时保留 0.2.x 支持，`engines.dsh` 为 `>=0.2.2-rc.5 <0.4.0-0`。
- **适配器契约双兼容**：0.3.0 把 `ImageRequestTarget` 的 `maxBytes` 拆成硬上限 `maxImageBytes` 与偏好目标 `imageTargetBytes`。变体适配器的 `imageRequestTarget` 现在同时返回三个字段，取值统一为原图字节数（不做缩放），因此同一份实现同时满足两代内核。
- 新增开发依赖 `@deepseek-ai/dsh-attachment`：`LlmAdapter` 的结构化实现在编译期才真正被校验。此前该类型无法解析、被 `skipLibCheck` 跳过，上述契约漂移不会让 `tsc` 报错。
- **新增真实内核集成测试**（`test/kernel.test.js`）：启动真实 `LlmRuntime`，覆盖变体注册与目录投影、`resolveModelInfo` 元数据委托、`providerRetryPolicy` 委托、请求图片预算字段、`llm/stream` 瀑布端到端桥接、`prepareCall` 路径、`llm/adapters-updated` 触发的增量变体注册、卸载后路由释放（`NO_ADAPTER`）以及原生纯文本路由的桥接。
- CI 改为双内核矩阵：0.3.0-rc.4（主基线，校验提交的 `lib/`）与 0.2.2-rc.5（兼容基线）各跑一遍完整测试套件。

## 1.0.2（2026-12-09）

- 同步中文 README 文案：slogan 与「导盲犬做了什么」一节改为与新插件市场描述一致的表述。
- 已收录到 awesome-dsh-plugin 插件市场（Vision & Multimodal 分类）。

## 1.0.1（2026-12-07）

- 优化插件市场的中文描述：改为说明「插件做什么」，去掉操作步骤与前置条件细节，避免卡片截断；标题与英文描述不变。

## 1.0.0（2026-12-07）

- 首个版本。
- **变体路由**：客户端在发送前就按目录声明的模态拦截——纯文本模型下贴图直接被输入框拒绝。插件为每个含纯文本模型的 provider 注册一条「导盲犬变体路由」（`guidedog-<原 provider>`）：同一批模型，但目录声明 `[text, image]`，让图片能正常进入发送流程；变体的 stream 把请求委托回原 provider，`llm/stream` 监听器在委托处完成识别与改写。用户只需在模型选择器里选一次带「（导盲犬）」后缀的变体模型，选择器有记忆，之后无需再切。
- 透明 `llm/stream` 瀑布桥接：纯文本模型 + 请求含图 → 看图模型先逐张识别 → 请求带着识别文本继续发给所选模型。
- **诚实披露**：桥接后的回答开头有一行说明（哪个模型看不了图、图片实际由谁识别），`disclose`/`discloseTemplate` 可配置，默认开启。
- 视觉路由：显式 `visionProvider`/`visionModel` 配置，或自动挑选目录里第一个声明图片输入的模型；插件激活初期 pi-ai 可能尚未注册，按退避兜底补扫。
- 并发识别、图片数上限、取消信号传递、任何失败优雅回落到运行时内置的纯文本投影。
- **识别结果缓存**：同一附件在同一视觉路由下只识别一次，避免后续轮次重复识别历史图片。
- **变体路由随目录变化重建**：provider 目录新增/删除模型或模态变化时更新变体；provider 消失或不再含纯文本模型时移除变体。
- **零运行时依赖**；严格 TypeScript 源码，类型从 `@deepseek-ai/dsh-llm` 导入。
- 自带 `node:test` 行为测试与 GitHub Actions CI。
