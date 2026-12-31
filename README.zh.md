# dsh-agent

[English](README.md) | 中文

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)(dsh)的**交互式 ACP v2 桥**:把 dsh agent 暴露成可被桌面/编辑器客户端托管的聊天后端——逐 token 流、运行态直报(`state_update`)、权限桥、取消。树外插件形态,不 fork dsh,依赖钉死 npm 精确版本。

由 [ALwith](https://github.com/ALwith-ai) 维护;**ALwith Desktop 是它的参考客户端**(dsh 的桌面端形态)。上游的 ACP 实现是刻意的 automation-only(仅新会话、只发已提交输出),本桥补齐交互式一侧。

> 状态:developer preview。覆盖 `session/new` + prompt + 流式 + 状态直报 + cancel + `session/resume`(live-first 接续、JSONL 持久化冷恢复、客户端 `replayFrom` 游标历史回放)+ 沙箱优先工具面与升级审批 + 自动上下文压缩(`dsh-compaction-basic`:步间压力与上下文溢出恢复)、人工 `/compact` 命令与工具结果裁剪 + 委派工具(`subagent` / `subagent_fork` / `send_message` / `list_agents` / `wait_agent`,进程内 spawn 与 fork 后端)+ 会话中切模型(`session/set_config_option`)+ LLM 会话标题(先落确定性截断,后台一次生成升级)+ 全部 dsh 预设(`standard` / `minimal` / `code` PTC,跑在适配 Bun 的官方进程运行时上 / `cordis` 运行时检查模式,只读 Cordis 工具组 + 随捆 `dsh-doc` skill)+ 面向宿主的 `plugins` / `sessions` 管理 CLI + 多厂商席位(`ALWITH_DSH_PI_PROVIDERS`:pi-ai 目录路由 —— openai / anthropic / google / xai / … —— 与 DeepSeek 适配器并挂)。

## 结构

| 文件 | 职责 |
|---|---|
| `src/bridge.ts` | ACP v2 服务器插件(改编自上游 automation-only v1 桥,MIT) |
| `src/codec.ts` | 线格式纯转换(改编自上游 codec) |
| `src/plugins.ts` | 插件清单:组合面即数据(逐预设 roster、核心行保护、用户覆盖) |
| `src/compose.ts` | 按清单组合运行时(不用 dsh loader/profile——组合确定性,Bun 可跑) |
| `src/plugins-cli.ts` | `plugins` 子命令:无活会话即可列出与开关插件 |
| `src/sessions-cli.ts` | `sessions` 子命令:经 dsh 自家 persistence 检查会话日志 |
| `skills/` | 随预设捆入的 skill(vendor 自 dsh cordis 预设,MIT) |
| `src/main.ts` | stdio 入口,供宿主 spawn |

## 运行

需要 Bun（已用 1.4.4 验证）；sidecar 不支持以 Node.js 运行。在仓库检出目录中，使用 `bun install --frozen-lockfile` 安装已锁定的依赖集合。

```sh
DEEPSEEK_API_KEY=… bun src/main.ts   # stdio 上的 ACP v2 服务器
bun test                              # mock 适配器协议测试,不打真模型
```

`session/resume` 语义:`replayFrom` 省略 = 只恢复上下文;`{ type: "start" }` = 整段对话重放为 `session/update` 帧。每个进程只挂一个持久化 provider,由 `ALWITH_DSH_PERSISTENCE` 选择:`dsh`(默认)把 dsh 自己的 JSONL 日志存在 `$ALWITH_DSH_SESSIONS_ROOT`(默认 `~/.dsh-agent/sessions`);`alwith` 把每个会话存成 ALwith 会话记录(`$ALWITH_DSH_PROJECTS_DIR/<项目键>/<sessionId>.jsonl`,明文 JSONL,兼容 Claude Code 消息,dsh 事件原样保留)。选 `alwith` 时 `session/resume` 也能接续 ALwith CLI 写的记录:消息、工具调用与结果重建成 dsh 事件,思考块不进模型上下文。两个 provider 都实现 dsh 0.4.1-alpha.1 的句柄合同(每会话单写者、实时事件路由与批量落盘屏障、首次追加前修复撕裂尾部、词表 fail-closed),并通过上游持久化契约测试。

`session/prompt` 在 Harness 将用户消息插入模型可见历史后立即返回 `messageId`，与实时 `user_message` 通知及保留的历史记录一致。回执不等待生成或轮末持久化检查点。排队消息若在插入前被取消，请求直接拒绝，不伪造回执。客户端用回执关联用户消息，并等待随后对应的 `idle` 事件判断完成。线上协议使用 ACP SDK 2.16.0 验证。

轮次结束（包括取消）在报告 `idle` 前等待 Agent 停稳及会话持久化检查点。忽略取消信号的工具可能延迟这一边界。取消尚未结束时拒绝新提示；活跃轮次中的空提示不会结束该轮。`session/close` 在释放 Agent 前排空待写事件，并取消后台标题任务。模型与检查点失败报告 `_error`，宿主据此保持失败待处理。

切换模型是原地记录会话的选择,从下一个模型步骤起生效;运行中的 Agent、历史与待处理输入都保留。不在供应商目录里的模型会被拒绝。恢复会话时沿用它记录的选择。

取消与关闭会主动丢弃待处理输入。没有私有的历史注入扩展:接续走 `session/resume`,由挂载的持久化 provider 提供。适配器必须响应中止信号，否则取消、关闭和退出都可能停滞。宿主可以设置进程退出期限，但强制终止可能丢失尚未刷盘的日志，恢复后历史可能不完整。后台标题收到中止信号后不会阻塞关闭。保留标准 ACP 错误码；面向人的错误消息不是稳定的机器解析接口。

在仓库检出目录中运行 `python3 scripts/verify-package.py` 可在本地验证打包产物。发布流程和验证器均使用 `bun scripts/pack.ts`，将 `bun.lock` 补入 Bun 生成的 tarball。验证器要求解包后的锁文件与仓库字节一致并记录 SHA256，执行生产依赖冻结安装（可能需要网络及原生构建环境），再通过声明的可执行入口对五个预设执行无需凭据的 ACP 检查。超时保护属于验证器，不属于桥接协议。日志和产物保留在输出路径；安装失败不会被绕过。发布包自带 Desktop 安装所需的锁文件。这不证明跨平台或真实模型厂商兼容性。

## 插件

各预设的组合面在代码里写死(确定性),但用户保有 dsh 的两个自由度——逐插件开关与逐插件配置——经覆盖文件(`$ALWITH_DSH_PLUGINS_FILE`,默认 `~/.dsh-agent/plugins.json`)生效;spawn 时读取,改动作用于新会话:

```sh
bun src/main.ts plugins list --preset standard   # 该预设的全部行,JSON
bun src/main.ts plugins set tool-web disabled    # 先校验再落盘
```

```json
{ "disabled": ["tool-web"], "config": { "bash-sandbox": { "timeoutMs": 120000 } } }
```

核心行(session、llm、沙箱、审批…)不可停用;停用某行会让另一启用行的 `requires` 落空时,拒绝并给出确切改法——两者都在写盘前炸清楚。`config` 条目与该行默认配置浅合并。

## License

[MIT](LICENSE);改编自上游 `@deepseek-ai/dsh-acp` 的部分见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## Harness 0.4.1-alpha.1

标准输入输出通道要求 ACP v2，拒绝 v1 初始化请求。运行 `bun test tests/stdio-v2.test.ts` 可使用本地模拟模型，在独立进程中验证握手、消息、取消和重启恢复。

整套 Harness 发布集来自 0.4.1-alpha.1。工具调用经由挂载的根工具注册表:除 `code` 挂 PTC 注册表外,其余预设都是原生调用。`apply_patch` 与 `edit` 并存,与上游默认一致。`list_agents` 与 `wait_agent` 随子代理控制行提供,`interrupt_agent` 关闭,与上游基础组合一致。不固定搜索供应商:DeepSeek 模型路由走旧的 Messages 搜索,其余路由走 DeepSeek Search API。不挂载先读后写的观察策略,与上游默认一致。DeepSeek API key 路由使用 `dsh-llm-deepseek-api-key`；工具结果使用当前扁平的 tool 角色消息契约。Cordis 提供 `cordis_inspect`，不模拟已移除的编写工具。

PTC 宿主和子进程均运行 Bun。程序遵循上游默认的作用域 REPL:每个存活的 Agent 一个进程,顶层绑定跨调用保留,顶层 `return` 被拒绝,输出经 `inspect(...)`。`src/ptc-bun-loader.ts` 使用 amaro 类型擦除和兼容 Bun 的继承管道流适配官方进程运行时，不需要 Node 可执行文件或旧 worker fork。Bun 没有 `node:module.registerHooks`;上游只在运行方提供导入处理器时用到它,本组合从不提供,该路径会明确报错而不是加载失败。文件隔离和运行时限仍生效；上游 V8 老生代堆限制在 Bun 下不生效。

### ACP SDK 2.2 与运行时组合

桥接使用 ACP SDK 2.16.0 (`experimental/v2/unstable`)。所有预设都挂载当前工具和子代理 API 必需的工作目录服务。JSONL 持久化使用上游模块插件，保留其依赖注入元数据；PTC 通过显式 `launch` 配置让宿主和子进程均使用 Bun。Harness 包与 Cordis peer 依赖固定为同一套上游发布版本。
