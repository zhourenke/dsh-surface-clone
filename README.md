# @zhourenke/dsh-surface-clone

**把当前会话「模型看得见的那一部分」重建为一个新的独立会话：不调用模型、不执行工具、不重新摘要。**

原生 `tool/call` → `tool/result` 配对、原始 `callId` / 工具名 / 参数字符串，以及当前可见的完整工具输出都会保留；已经被压缩或替换掉的历史不会进入新日志。适合在源会话空闲、想把「当前 surface」原样续接到一个干净日志时使用。

## 它解决什么问题

上下文压缩会把旧消息替换成检查点，原生 fork 又会复制完整事件前缀。本插件只迁移当前 surface：

- 当前系统提示、用户消息、assistant 消息、工具结果按原顺序重建
- 原生工具调用与结果保持同 step 配对，工具输出不裁剪
- turn/step 分组按 surface 节点原属的源位置重建，不因回合中途注入的用户消息另起 turn
- 标准 compaction 检查点保留在它实际所在的 surface 位置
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
| `/surface-clone attach <session-id>` | 只重试挂接一个已经落盘的目标，不再创建 |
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

目标是**源会话所在工作区**里的一个新会话，不是命令执行时界面当前选中的工作区。若在会话列表里找不到，先切换到源会话所属的工作区并展开该工作区分组；目标的 `createdAt` 是源切点时间，列表可能按时间把它排在较早的位置。宿主侧的会话列表是拉取式的，刚创建后如果分组仍是折叠状态或页面尚未重新连接，刷新一次页面再展开即可。

同一源 cut 重复执行会复用同一个目标 id，不会产生第二份会话；源日志增长后 cut 变化，会自然得到新的目标 id。挂接失败时错误信息会带上已落盘的目标 id，用 `attach` 重试即可。

## 保留与拒绝

保留：

- 当前 surface 上的 system / user / assistant / tool-result 消息
- assistant 内嵌的 provider stream、usage 与 provider replay metadata
- `tool/call` 的原始 `callId`、工具名、参数字符串
- `tool/result` 的当前可见内容（含大结果全文）、`error` 与 `meta`
- 标准 compaction 检查点：作为普通 user 消息放回实际 surface 位置
- 最新 `request/header`、`model/selection`、`agent-preset/selected`、`working-directory/change`
- 源会话最新的 durable 标题，按原生 fork 规则追加序号

拒绝（给出具体原因，不会静默摘要或截断）：

- 运行中的 turn/step、排队消息、未结束的 compaction
- 子代理会话、含 `developer/message`（动态工具增删）的会话
- `image/offload`、PTC dispatch、`TOOL_NOT_STARTED` 修复结果
- 缺失或不匹配的 tool 配对、缺失的可见附件
- 历史工具名不在最新 `request/header` 中（无法证明工具定义等价）

`developer/message` 不是普通聊天文本，而是模型可见的增量工具变更记录：其中的 `tool-addition` 块绑定到历史上的某个 `request/header`，`tool-removal` 块也会改变模型当时可见的工具表。本版只发射一个最新 header，无法在不改变模型可见工具表的前提下重映射这些历史引用；静默丢弃它们会让目标看起来正常、实际却和源会话不同，因此选择明确拒绝。要支持这类会话，需要重放整段 header 序列并逐点校验工具调用所属的 header，这属于后续版本。

## 已知限制

- 目标不复制 todo、goal、plan、子代理目录、权限/审批/沙箱状态；这些是源会话的运行时状态，不是当前 surface。标题只复制 durable `session/title`，不复制 UI 临时显示名。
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

测试会构建产物并运行全部用例，覆盖可见 surface 保真、原生工具配对与大结果字节比较、compaction 检查点、tool-result replacement、标题与序号、开放边界拒绝、真实 V4 校验、真实 JSONL 落盘与冷读、重试挂接、命令路径和拒绝行转发。

## 配置

本插件不提供配置项。

## 兼容性

在 v0.2.2-rc.5（2026-12）下测试通过。

## 许可

MIT
