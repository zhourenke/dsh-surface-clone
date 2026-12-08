# @zhourenke/dsh-surface-clone

**把当前会话「模型看得见的那一部分」重建为一个新的独立会话：不调用模型、不执行工具、不重新摘要。**

原生 `tool/call` → `tool/result` 配对、原始 `callId` / 工具名 / 参数字符串，以及当前可见的完整工具输出都会保留；已经被压缩或替换掉的历史不会进入新日志。适合在源会话空闲、想把「当前 surface」原样续接到一个干净日志时使用。

## 它解决什么问题

上下文压缩会把旧消息替换成检查点，原生 fork 又会复制完整事件前缀。本插件只迁移当前 surface：

- 当前系统提示、用户消息、assistant 消息、工具结果按原顺序重建
- 原生工具调用与结果保持同 step 配对，工具输出不裁剪
- 动态工具增删（`developer/message`）连同其历史 `request/header` 一起重建，工具声明历史与源等价
- turn/step 分组按 surface 节点原属的源位置重建，不因回合中途注入的用户消息另起 turn；来自较晚 turn 的系统提示与第一个有内容的 step 合流，不会留下空轮次
- 事件时间沿用源事件，因此克隆里的轮次时长、模型用时、工具用时与吞吐量都是源会话的真实值
- 标准 compaction 检查点保留在它实际所在的 surface 位置
- 只存在于日志、不进入模型上下文的状态跟随它们所属的可见节点：已卸载图片的占位标记、`run_code` 的程序化子调用记录、宿主的工具修复结果
- 被遮蔽的历史、失败尝试、重试、权限/审批、运行状态不进入目标日志

整个过程零模型调用；目标会话在用户自己发出下一条消息之前不会产生任何 LLM 请求。

## 前置条件

| 需要 | 说明 |
|---|---|
| DSH | `0.2.2-rc.5`，Web profile，会话格式 V4 |
| 源会话 | 当前已打开、空闲、已闭合；没有运行中的 turn/step、排队消息或未结束的 compaction |
| 本仓库 | 已执行 `pnpm install` 与 `pnpm run build`（插件从自己的 `node_modules` 解析宿主包） |

## 安装

本工作区用连接点安装：

```powershell
cd <本仓库路径>
pnpm install
pnpm run build
dsh plugin --profile web add "link:<本仓库路径>"
```

安装或更新后需要**手动重启 DSH**：宿主半边在进程启动时由 loader 加载。本插件没有配置项，不需要为配置改重启。

卸载：

```powershell
dsh plugin --profile web remove @zhourenke/dsh-surface-clone
```

`link:` 安装的卸载可能留下孤立的连接点；确认 `~/.dsh/profiles/web/node_modules/@zhourenke/dsh-surface-clone` 已经不在，若仍在则手动删除。手工连接点安装的卸载方式：删除该连接点，从 profile 的 `dsh.profile.bundles` 里摘掉包名，然后手动重启。

## 用法

在**源会话**的输入框里发送：

| 命令 | 作用 |
|---|---|
| `/surface-clone preview` | 只做检查与规划，报告保留/省略多少，不写盘 |
| `/surface-clone` 或 `/surface-clone apply` | 创建目标会话（同一源 cut 已存在则复用）并挂到源工作区 |
| `/surface-clone attach <session-id>` | 挂接已有会话并重新发布列表行 |
| `/surface-clone help` | 打印用法 |

命令注册时声明了自由输入提示，Web composer 会把它当作可带参数的 slash command；如果升级后仍把 `/surface-clone preview` 当普通消息发给模型，先确认宿主已重启并刷新页面。宿主侧解析器本身支持参数。

如果一行以 `/surface-clone` 开头但不符合上述形式（例如 `/surface-clone preview 后面还有一段话`），插件不会只报一个截断错误：它会把**完整原始行**作为一条普通用户消息转发给源 Agent，并在命令卡片里重复整行。命令结果全部是多行文本，Web 命令卡片因此可以点开查看完整内容；单行结果只会显示省略号，这是卡片渲染的固定行为。

成功时返回类似：

```text
Created session-1f0a…
Workspace: "CreatePlugin"
Title: 原会话标题 (1)
Visible surface nodes: 12
Output events: 19
Tool calls: 3
Tool results: 3 (128.0 KiB)
Source events omitted: 47
```

目标标题按原生 fork 的规则生成：读取源会话最新的 durable `session/title`，追加或递增末尾序号，并避开列表里已占用的标题。源会话没有 durable 标题时，目标也没有标题；目标仍可正常打开。

新会话会加入**源会话所在的工作区**。创建成功后，Web 侧栏会立即收到新行，默认按最近更新排序，和原生 fork 一样；行里的标题与其他列表属性直接取宿主自己的冷投影，不另写一份。`/surface-clone attach <session-id>` 可以重新发布已落盘会话的列表行。发布是尽力而为：发布失败只记录日志，会话本身已经落盘并挂接，用 `attach` 重新发布即可。

同一源 cut 重复执行会复用同一个目标 id，不会产生第二份会话；源日志增长后 cut 变化，会自然得到新的目标 id。挂接失败时错误信息会带上已落盘的目标 id，用 `attach` 重试即可。

## 保留与拒绝

保留：

- 当前 surface 上的 system / user / developer / assistant / tool-result 消息
- assistant 内嵌的 provider stream、usage 与 provider replay metadata
- `tool/call` 的原始 `callId`、工具名、参数字符串
- `tool/result` 的当前可见内容（含大结果全文）、`error` 与 `meta`
- 标准 compaction 检查点：作为普通 user 消息放回实际 surface 位置
- `model/selection`、`agent-preset/selected`、`working-directory/change`
- 已卸载图片：决策在目标消息上直接物化为 `offloaded: true` 的图片块，下一步请求继续发占位文本
- 程序化工具调用（PTC）：`run_code` 根调用名下的 `tool/ptc-dispatch-start` / `tool/ptc-dispatch` 记录，顺序与时间戳原样复制
- `TOOL_NOT_STARTED` 修复结果：源日志只为被广播却没记录的调用留下了宿主修复结果时，克隆复制该结果，不伪造 `tool/call`
- 源会话最新的 durable 标题，按原生 fork 规则追加序号
- 动态工具增删：当前声明系列的历史 `request/header` 序列与可见 `developer/message`，按新 seq 重映射 `headerSeq`

拒绝（给出具体原因，不会静默摘要或截断）：

- 运行中的 turn/step、排队消息、未结束的 compaction
- 子代理会话
- 宿主没有注册对应消息投影、因而无法折叠的决策事件（例如缺 `dsh-compaction-image-offload` 时的 `image/offload`）
- 根调用仍可见时不完整的程序化子调用记录（重复的 start、没有 start 的 settle、始终没有 settle 的子调用）
- 既没有 `tool/call`、也不是宿主修复结果的工具结果
- 缺失或不匹配的 tool 配对、缺失的可见附件
- 不携带工具增删消息的会话里，历史工具名不在最新 `request/header` 中（无法证明工具定义等价）
- 当前声明系列里的工具增删消息已被 compaction 遮蔽，且其后没有新请求重新开始声明系列（折叠出的工具历史与源不一致）

含 `developer/message`（动态工具增删）的会话现在会被忠实重建。`tool-addition` 块绑定到历史上的某个 `request/header`，因此本版会把该会话当前工具声明系列的 header 一起复制，逐条重映射 `headerSeq`，并在写盘前用宿主折叠出的 `toolHistory()` 与源会话逐项比对：一致才继续，不一致就明确拒绝。被 compaction 遮蔽的旧系列变更不进入目标，因为它们早已被后续系列的 reset 清除；只有“改动发生在本系列、却已被遮蔽”的这种情况无法证明等价，会得到 `UNSUPPORTED_TOOL_HISTORY`。

只存在于日志的状态按“跟随可见节点”处理，不做全局复制：

- 已卸载图片。`image/offload` 是消息投影，宿主把命中的图片块标成 `offloaded: true`，请求装配时改发占位文本。克隆沿用投影后的消息，因此决策直接物化在目标消息里；写入的是带标记的图片块，不是新的 offload 事件，所以不依赖目标端再放一次决策。
- 程序化工具调用（PTC）。子调用记录本身不进入模型上下文，但会话视图把它们挂在 `run_code` 的根调用下，todo 历史也从中折叠。克隆按 `rootCallId` 收集这些记录，放在根调用的 `tool/call` 与 `tool/result` 之间，保留原顺序与时间戳；根调用不在当前 surface 时，对应记录留在源里。
- `TOOL_NOT_STARTED` 修复结果。fork 或崩溃会在 step 里留下“assistant 广播了调用、却没有 `tool/call` 记录”的形状，宿主用合成错误结果收尾。克隆复制那个结果、不补造 call；fork 形态的身份里嵌着自己的事件序号，而目标序号必然不同，所以只重铸这一处序号，内容与 `error` 原样保留。

## 已知限制

- 目标不复制 todo、goal、plan 等投影状态值，也不复制子代理目录、权限/审批/沙箱状态；这些是源会话的运行时状态，不是当前 surface。PTC 子调用记录属于历史记录，会随根调用保留。标题只复制 durable `session/title`，不复制 UI 临时显示名。
- 工具结果里的 spill locator 与附件引用按原样复制；只有底层 DSH home 中的对象仍然存在时才可读。
- 目标恢复后的第一次请求会重新装配 system prompt 和工具表；动态上下文、时间、插件注入与源会话可能不同，因此不能保证首请求逐字节相同，也不能保证 provider 缓存命中。
- 源会话使用的 provider/model 必须仍然可用；目标按源 header 记录的模型路由继续。
- 首版只支持当前已打开、空闲、已闭合的普通 V4 会话；崩溃后带未闭合 turn 的日志需要先让宿主恢复收尾。
- 同一源 cut 固定映射到一个目标 id；如果确实需要同一 cut 的第二份副本，请先让源日志增长（例如追加一条消息）再执行。

## 验证

1. 命令返回 success，并给出新会话 id。
2. 会话列表 / 源工作区里出现该 id；打开后，历史里的工具调用卡片与结果全文仍在。
3. 需要直接核对落盘时，会话文件是 zstd 压缩的 JSONL（`session.v4.jsonl.zstd`），没有可直接读的 `.jsonl`。先用 Node 自带 zstd 解压：

```powershell
node -e "const fs=require('fs'),z=require('zlib'); const p=process.argv[1]; fs.writeFileSync(p.replace(/\.zstd$/,''), z.zstdDecompressSync(fs.readFileSync(p)))" "<path>\session.v4.jsonl.zstd"
```

第一行是 header，后续每行一个事件；可检查 `tool/call` 与 `tool/result` 的 `callId` 配对，以及消息事件的 `surfaceOp: "append"`。

4. 插件自身校验：

```powershell
pnpm test
```

测试会构建产物并运行全部用例，覆盖可见 surface 保真、原生工具配对与大结果字节比较、compaction 检查点、tool-result replacement、动态工具增删的声明系列复制与工具历史等价、标题与序号、开放边界拒绝、真实 V4 校验、真实 JSONL 落盘与冷读、重试挂接、命令路径和拒绝行转发。

## 配置

本插件不提供配置项。

## 兼容性

在 v0.2.2-rc.5（2026-12）下测试通过。

## 许可

MIT
