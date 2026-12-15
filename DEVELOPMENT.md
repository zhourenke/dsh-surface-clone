# DEVELOPMENT — @zhourenke/dsh-surface-clone

本文件面向维护者，不进入安装载荷（`package.json` 的 `files` 不含它）。

## 1. 设计边界

- **只迁移当前 surface。** 输入是源会话在一个切点上的 `readEvents()` 与 `deriveMessages()`；输出是一个全新的、`isSeeded: false`、`delegationDepth: 0` 的 V4 会话。
- **零模型调用、零工具执行。** 所有工作都是纯数据转换 + 宿主持久化；命令处理器不访问 `llm` 或 `tools` 服务。
- **严格模式。** 无法证明等价的输入直接拒绝，绝不静默摘要、截断、补造 `tool/result` 或退回全量 fork。
- **源 Agent 的运行时状态不迁移。** 运行中的工具执行器、审批、后台任务、子代理运行状态仍属于源会话；首版要求源 Agent `status === 'idle'` 且 inbox 为空。
- **会话级开关随克隆迁移。** 目标是非 seeded 的新根会话，宿主不会替它继承任何折叠状态；凡是宿主“从日志折叠出如何运行会话”的开关，必须在计划里重新记录，否则克隆会静默落到部署组合默认值（模型、权限预设与其 sandbox/approval 两个旋钮、团队协作、计划模式、工作目录、agent 预设）。与之相对，属于源会话自身执行过程的状态（开放轮次、inbox、审批历史、goal、job、schedule、团队成员与任务）一律不迁移。
- **预览与写入共用同一条准备路径。** `preview` 与 `apply` 都走 `prepareClone()`：规划、两份宿主校验、附件可达性、工作区归属、已落盘目标的逐事件前缀复验完全一致，只有写入、冷读回验、挂接三步是 `apply` 独有。因此预览失败的位置就是写入会失败的位置，预览报告的目标 id、工作区、工作目录、标题与统计也与写入逐字一致；唯一无法预览的是并发创建竞态与写盘本身。
- **命令结果只有一个字段集。** `format.ts` 的 `CloneReport` 决定 preview / 新建 / 复用三种结果的字段与顺序（outcome 行、目标、来源、工作区、工作目录、标题、会话开关、统计），三个入口不允许各自拼装。这样预览才真的能替代一次写入后才知道结果。会话开关只描述计划实际发射的那几条记录，所以预览里看到的权限与团队状态就是写入后克隆里的状态。

## 2. 文件

| 文件 | 职责 |
|---|---|
| `src/index.ts` | 插件入口、`/surface-clone` 命令、`preview/apply/attach` 解析、`apply()` 注册 |
| `src/source.ts` | 活的切点快照（含 `toolHistory()`）、settled 检查、顶层会话准入、有效状态提取 |
| `src/plan.ts` | 纯规划器：surface 顺序 → 合法 turn/step 骨架，重发射消息、工具配对与工具声明系列；目标 id 由计划事件算出 |
| `src/preflight.ts` | 写盘前宿主校验（分离 Session 折叠 + V4 关系 + 消息深等）+ 写后冷读复验 |
| `src/inspect.ts` | 用宿主自己的 Session data 构造分离 Session（候选日志与已落盘日志共用同一条路径） |
| `src/clone.ts` | 准备路径（`prepareClone`）、预览（`previewSurfaceClone`）、持久化编排、幂等复用、工作区挂接、冷投影块与缓存检查点、挂接失败重试 |
| `src/title.ts` | 源 durable 标题读取、fork 序号递增、避开已占用标题 |
| `src/attachments.ts` | 可见附件在宿主机文件上的可达性检查 |
| `src/format.ts` | 命令结果文案：唯一的 `CloneReport` 字段集，全部多行，供可展开命令卡片使用 |
| `src/errors.ts` | 稳定错误码与 `SurfaceCloneError` |

## 3. 事件重建形状

最小事件形状（`turn`/`step` 编号连续，但分组按 surface 节点原属的源 turn/step 重建）：

```text
[model/selection]          log-only, 最新有效选择
[agent-preset/selected]    log-only, 最新有效预设
[working-directory/change] log-only, 最新有效 cwd
[permission/preset]        log-only, 最新记录的权限预设身份
[sandbox/mode]             log-only, 最新记录的 sandbox 模式
[approval/policy]          log-only, 最新记录的审批策略
[team/mode]                log-only, 源记录过的团队协作开关（如有）
[plan/mode]                log-only, 源记录过的计划模式开关（如有）
turn/start {turn:1}
  step/start {turn:1, step:1}
    system/message   append, 保护头（源没有 system 节点时插入空 system）
    user/message     append, 当前投影后的消息
    request/header   log-only, 源最新 header，reason: 'initial'
    assistant/message append, 当前消息 + 原 stream/usage/replay state
    tool/call        same callId / name / raw arguments
    tool/result      append, 当前可见结果（含 error/meta）
  step/end
turn/end {kind:'completed'}
[session/title]           log-only, 源标题 + fork 序号，source: user
```

`tool/call` 与它的 `tool/result` 之间会按源顺序插入该根调用的 PTC 记录；被广播却没有开始记录的调用没有 `tool/call`，修复结果直接跟在 assistant 消息之后。

含 `developer/message` 的源改用“声明系列”形状：从源日志最后一个声明系列 reset 点（`reason: 'series'` 或 `startsSeries`）起的每个 `request/header` 都以 log-only 复制，可见的 `developer/message` 按 surface 位置重发射，并把 `headerSeq` 重映射到复制出的 header。第一个复制出的 header 的 `reason` 改写为 `initial`，因为目标是一段新对话。header 与 developer message 之间的相对顺序按源日志位置锚定，而不是按 surface 位置：replacement 之后的 surface 节点 seq 不单调，但折叠工具历史只关心这两类事件之间的先后。

规划器按 surface 节点顺序遍历，规则：

- `system` 必须是第一个 surface 节点；否则先插一条空 system 保护头。空 system 不产生模型消息。
- 每个 surface 节点按源日志中它所在位置解出源 turn/step：`turn/start` 切换 turn，`step/start` 切换 step。源 turn 变化时关闭当前 step/turn 并开新 turn；仅 step 变化时在同一 turn 内关闭旧 step、开新 step。因此回合中途注入的 user 消息不会另起 turn。
- 投影后的 system 头可能来自较晚的源 turn（例如 compaction 替换了 prompt）。它不是自己的一轮：对话视图不为 system prompt 渲染消息，只装着头的一轮会显示成一个空的“已完成”轮次。规划器因此把头皮缓冲到第一个有可见内容的 step，在那个 step 打开后先发射头、再发射该节点。源只有 system 节点时，收尾阶段补一个合法轮次来放它。保护和头的投影消息在缓冲时算出，`copied` 计数在真正发射时记账。
- 事件时间沿用源事件的时间，`turn/start` 与 `step/start` 取该 step 在源里的起始时间；synthesized 事件取它所包围节点的时间。这样轮次时长、模型用时、工具用时、TTFT、吞吐都由真实时间算出。replacement 会让 surface 顺序与日志时间顺序不一致（检查点可能晚于它后面的保留节点），克隆不重排也不夹逼这些时间：宿主统计折叠对每个区间都有非负保护，而行序始终由 `seq` 决定。
- 多条连续 user、或 assistant 之后仍在同一源 step 的 user，都留在当前 step。
- assistant 的 `tool-call` block 按内容顺序查找源 `tool/call`，校验 `name` 与 `arguments` 完全一致后重发射；`tool/result` 按 surface 顺序发射，确保并行工具的结果顺序与源一致。
- step 关闭前所有 call 必须已经 resolve；否则 `TOOL_CALL_UNRESOLVED`。
- compaction 检查点就是当前 surface 上的 `user/message`，按普通 append 放回实际位置，`source`（含 `compact-checkpoint` 标记）原样保留；`sourceEventSeqs` 丢弃（旧 seq 不再合法）。
- 所有 `seq` 从 0 连续，`turn`/`step` 从 1 连续；只重映射明确支持的事件，不递归改写看似 ID/seq 的字段。
- 标题事件放在最后：它是 log-only，不进入 surface；`messageSeqs: []` 与 `source.kind: 'user'` 是 V4 对显式用户标题的硬性配对。

## 4. 工具保真

- `tool/call` 不直接进入 provider 消息，但它是 V4 日志配对、UI 卡片和恢复依赖，因此必须与 assistant block 一致。
- `tool/result` 使用**当前投影后的 message**，而不是原始事件内容：tool-result replacement（如 pruner）只迁移当前可见内容，被遮蔽的旧正文不会复活。
- 大结果按 content 原样复制；测试用中文/多字节文本做 UTF-8 字节比较。
- 只被广播、没有记录过 `tool/call` 的调用，靠源日志里的 `TOOL_NOT_STARTED` 修复结果成立。规划器预扫这类结果（`ToolNotStartedError` + `TOOL_NOT_STARTED` + `message.isError` + 无 `sourceEventSeqs` + 身份前缀），把它当作 pending 的“未开始”分支：不发 `tool/call`，结果原样复制。V4 只接受 `forked-tool-result-<callId>-<seq>` 与 `interrupted-tool-result-<callId>-<n>` 两种身份，所以前缀不合法时拒绝 `UNSUPPORTED_TOOL_REPAIR`，绝不另造身份。
- fork 形态的修复身份嵌的是**结果自己的事件序号**（`assertV4ForkResult` 要求它等于行 seq），克隆重编号后必须重铸这段序号；其余字段与 `error` 原样复制。这是克隆唯一会改写消息身份的地方，因此 `ClonePlan.targetMessages` 是按 surface 顺序对齐 `sourceMessages` 后的期望列表，预检与回读都用它比对，`sourceMessages` 仍保持与源逐项相等。
- 图片卸载不重放决策事件：`image/offload` 是消息投影，`foldSurface` 折叠后的消息已经带 `offloaded: true`，复制这条投影消息就是物化。宿主没有注册该投影时折叠本身就会失败（`UNSUPPORTED_PROJECTION`），不会出现“源已卸载、目标又发图片”的分叉。
- PTC 子调用记录按 `rootCallId` 归组，在根调用的 `tool/call` 之后、`tool/result` 之前按源顺序与源时间发射；这样嵌套的 `parentCallId` 链在 V4 关系校验里天然成立。生命周期只对真正复制的那一组证明：start 重复、settle 无 start、start 永不 settle 时拒绝（`UNSUPPORTED_PTC`）；根调用不在当前 surface 时，整组记录连同校验一起略过，因为崩溃恢复留下的未闭合子调用不应让一份无关的克隆失败。

## 5. 有效状态与工具定义

- 不含 `developer/message` 的源只复制最新 `request/header`（provider/model/reasoning/sampling/tools）。目标的 `modelSelection` 投影会由该 header 得到 `lastUsed`，从而按源模型路由继续。
- 含 `developer/message` 的源复制整个当前声明系列：最后一个 reset 点之后的所有 `request/header`，加上这些可见 developer message 所引用的历史 header。这样目标折叠出的 `toolHistory()` 与源逐项相等，下一次请求的 provider 工具声明与 developer 消息过滤结果也一致。
- 折叠等价由宿主自己证明：把候选日志交给宿主自己的 Session data（`checkSessionLog` + `ArraySessionData`，不开存储）并让 Session Store 构造分离 Session，其 `toolHistory()` 与源会话 `toolHistory()` 深等、`requestHeader()` 与源最新 header 深等；任一不等就拒绝。`sourceToolHistory` 由 `LiveSession.toolHistory()` 提供，缺失时含工具增删的源直接拒绝，因为无法证明等价。
- 被 compaction 遮蔽的 developer message 不进入目标。若它属于更早的声明系列，后续 reset 已经清除其 update，折叠结果不受影响；若它仍属于当前系列（遮蔽后没有新请求重置系列），源与目标的折叠结果必然不同，因此明确拒绝 `UNSUPPORTED_TOOL_HISTORY`。
- 若源在最后一个 header 之后还有 pending `model/selection`，一并复制，目标的 `next` 选择与源保持一致。
- `agent-preset/selected` 与 `working-directory/change` 一并复制；header 的 `agentPreset` 取有效预设。
- **会话级开关按“源日志的最后一条记录”复制，不按部署默认值补齐。** `permission/preset`、`sandbox/mode`、`approval/policy`、`team/mode`、`plan/mode` 各自折叠成目标的对应投影：权限预设与两个旋钮决定执行时的文件策略与审批策略，团队开关决定 `agentTeam`，计划模式决定下一轮是否带计划指引。做法与上面几项相同——取每类事件在源日志里的最后一条，按固定顺序在第一个可见 turn 之前 log-only 发射；源没记录过的类型就什么都不发，绝不凭部署默认值补一条。
- 这些开关必须复制，因为**宿主不会替一个非 seeded 的新会话继承它们**：每个投影在日志里没有记录时返回“未设置”，消费方再退回组合默认值。宿主的 `permissionPresets.pinInitialPermission()` 只在“三类权限事实全缺且没有 seed 收尾”的全新会话上使用用户全局默认预设；会话一旦带上 `session/end-seed`（恢复、fork、克隆都是），它就走保留分支，缺失的旋钮用组合默认值填。克隆因此在没有这些记录时会静默变成部署默认权限与默认团队状态。
- 这些开关**不读取宿主实时状态**，只复制源日志里的记录。克隆要延续的是源会话实际记录下来并按之运行的状态，而不是本次命令执行时刻的部署默认值；源若从未记录过某一项（例如团队协作只由启动默认开启，日志里没有 `team/mode`），目标同样不记录，行为与源保持一致。
- 因为开关会进入计划事件，它们同时进入目标 id 指纹（见 §6）：改了权限预设或团队开关就是另一份克隆，不会复用到设置已过期的旧目标。
- 不含 developer message 的源仍检查历史工具名都能在最新 header 的 `tools` 中找到；含 developer message 的源由折叠等价替代该检查，因为退役工具可能合法地只存在于更早的声明系列。
- 不复制 `request/context`；它是路由元数据，恢复后由目标重新解析。

## 6. 幂等与重试

目标 id 是克隆内容本身的指纹：

```text
sha256("dsh-surface-clone:v2\n" + sourceId + "\n" + cwd + "\n" + preset + "\n" + JSON(计划事件，不含标题))[0..16]
→ set UUID v4 version/variant bits
→ "session-<8-4-4-4-12 hex>"
```

- **指纹取自将要写入的内容，不是源日志的尾部。** 命令本身会往源会话写 `command/run` 与 `command/done`，所以「源日志变长」不等于「这次要克隆的东西变了」。按 `<事件数>:<最后事件时间>` 取指纹时，每执行一次命令就把切点推进两条记录：同一个表面每次都会得到新 id，复用因此在真实宿主里从不发生，用户会看到同一份对话生成 `(1)`、`(2)` 两份克隆。改按计划事件取指纹后，源日志多出多少条不被克隆的记录都不影响 id；而任何**会被克隆**的变化都必然改变计划，因此必然改变 id，不会出现「内容变了却复用到旧目标」。
- 目标 id 采用原生 `session-<uuid>` 形状；字节来自内容指纹而不是随机源，因此仍是确定性的。
- 标题不进指纹：它取决于当时已占用的标题集合，若计入指纹，重试会因为标题集合变化而被判成另一份克隆。指纹在标题事件写入之前算出。
- 事件时间沿用源事件时间，因此同一切点可重建相同的事件前缀。新会话 header 的创建时间取墙钟，供 Web 默认按最近更新排序。
- 已存在目标时，按**不含标题事件**的 surface 前缀逐事件 `isDeepStrictEqual` 复验；通过则复用并确保挂接，不写第二份会话。标题在每次尝试时都按当前集合选，但复用只取已存日志里的那个，所以重试不会因为标题集合变化而判成冲突。
- 目标已被继续对话时，前缀仍然相等；复验通过，后续事件保留。
- 挂接失败不会回滚已落盘目标；错误信息带目标 id，`/surface-clone attach <id>` 只重试挂接。
- 只有前缀不一致才报 `TARGET_CONFLICT`，绝不覆盖。

指纹换算法意味着**旧算法写下的目标不再被识别**：升级后第一次执行会在同一表面新建一份，此后恢复正常复用。这是刻意的取舍——保留旧 id 只能靠扫描所有会话去猜哪一份是同一份克隆，而那份猜测无法证明。

## 7. 落盘与冷读

复用官方导入器的冷创建路径：

```text
preflight (checkSessionLog + 分离 Session 折叠 + restoreReleasedV4Artifact + message deep-equal)
→ sessionPersistence.create(header, { inheritedEventCount: 0 })
→ handle.append(events)
→ handle.flush()
→ handle.close()
→ sessionData.open(id, { mode: 'read' }) + readEvents()
→ restoreReleasedV4Artifact + 分离 Session 折叠 + message deep-equal
→ workspace.attachSession(id)
→ optional projectionCache.write(分离 Session)（把冷行写进持久缓存）
→ optional sessionProjections.getProjections(data, summaryKeys())（冷投影块）
→ api-session/added（已落盘的冷会话摘要，携带同一份冷投影块）
```

- 分离 Session 校验消息形状与 surface 折叠（宿主自己的 `checkSessionLog` 先校验 header、事件外壳、序号与继承切点）；`restoreReleasedV4Artifact` 校验 V4 header、词汇表、生命周期、工具配对与所有权。
- JSONL 冷读在 `finish()` 里再次跑 `assertReleasedV4Relationships`，所以写后回读是真正的冷读门槛。
- 冷投影块由宿主自己的投影注册表折叠：`sessionProjections.getProjections(data, summaryKeys())` 一次读只算汇总键，返回值原样作为 `api-session/added` 的 `values`/`asOfSeq`。插件不再自己折列表元数据，也不再自己过滤键——那两件事都是宿主投影单元本身。
- 克隆不会进会话存储，所以投影缓存不会替它写行。挂接前后各做一件事：`projectionCache.write(分离 Session)` 把冷行写进持久缓存（失败只记日志），`getProjections` 读同一个日志给出发布块。于是发布的行与刷新后列表读到的冷行来自同一份状态，标题在刷新后仍在。
- 注册表缺失或折叠失败时，行里不带投影块，只留 header 事实（`sessionId`/`cwd`/`origin`/`parentSessionId`/`updatedAt`/`blank`）——这与宿主自己的冷行在缓存无行时的形状一致，插件不另造一份列表元数据。
- 发布失败只记录日志。会话已经落盘并挂接，命令仍报成功，需要时用 `attach` 重新发布；创建、复用和 `attach` 都走同一条挂接与发布路径。
- `projectionCache` 是可选服务。Web 使用同一个 `api-session/added` 事件接收原生会话，按会话权限转发，客户端按 ID 合并。不为发布摘要激活 Agent。

## 8. 依赖与安装形态

- 宿主包全部是 `peerDependencies`（optional），运行时从插件自己的 `node_modules` 解析（本工作区用连接点安装）。没有把宿主服务实例或品牌对象传给插件自己的纯函数校验器，所以不会出现跨副本的模块私有状态问题。
- 如果从 git 安装，pnpm 不会自动安装 optional peer；那时需要保证 `@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-session-store`、`@deepseek-ai/dsh-session-data`、`@deepseek-ai/dsh-session-format-v3-to-v4`、`@deepseek-ai/dsh-commands` 等可从插件目录解析。当前 README 只承诺连接点安装，不承诺 GitHub 一条命令安装。
- `inject` 里的 `sessionData` 是硬依赖：候选日志的分离 Session 必须由宿主的 Session data 服务构造，没有它就证明不了 `toolHistory()` / `requestHeader()` 等价。
- 分离 Session 的 state cell 挂在 Session data 服务的 State Map 上，随服务存活而不随 data 释放；一次命令会造几个（预检、回读、缓存检查点），数量与命令次数同阶，可接受，但不要在循环里反复构造。
- 新增内部模块时，`package.json` 的 `files` 必须覆盖 `lib/**/*.js`；只列 `lib/index.js` 会让安装载荷缺模块，而本地 `pnpm test` 仍然全绿。

## 9. 测试矩阵

`pnpm test` 先构建再跑全部用例。覆盖：

- 模块契约：`name` / `inject` / `apply` / 命令注册
- 普通多轮：surface 顺序、角色、来源、工具配对、大结果字节、源时间戳保留、空轮次不产生
- 无 system 头的空保护头
- 标准 compaction replacement：检查点位置、shadowed 历史不进入目标
- 较晚 turn 的 system 头：与第一个内容 step 合流，不留下只有 system 的轮次
- tool-result replacement：当前可见内容而非旧版本
- 危险边界：开放 step、开放 turn、开放 compaction、缺 call、缺 result、call 参数不匹配、子代理、缺少消息投影的决策事件、不完整的 PTC 记录、非修复形态的无 call 结果、历史工具定义缺失、附件缺失、busy/inbox 非空
- 日志状态跟随可见节点：`image/offload` 物化为 `offloaded: true` 块且目标不再含决策事件、PTC 记录按根调用顺序与时间复制、根调用被遮蔽时记录既不复制也不校验、两种 `TOOL_NOT_STARTED` 修复（原样复制 / fork 身份重铸序号）都能通过 V4 关系校验
- 工具增删：声明系列 header 复制与 `headerSeq` 重映射、`toolHistory()` 深等、只删除型消息不带 `headerSeq`、缺折叠历史拒绝、被遮蔽且已 reset 的旧系列仍可证、当前系列被遮蔽拒绝
- 真实 JSONL：V4 写盘、冷读、第二进程读取、同 cut 复用、挂接失败重试、目标冲突、PTC 与两种修复结果的落盘回读
- 幂等指纹：同一表面上追加 `command/run`/`command/done` 后仍得到同一 id 与逐事件相同的计划，并且真实落盘时复用而不是新建；少一个 turn 的表面得到不同 id；**改了会话开关的表面同样得到不同 id**
- 会话开关：权限预设、sandbox、审批、团队协作、计划模式都按 log-only 复制且 `surfaceOp` 为空，`plan.settings` 与记录一致；源没记录过任何开关时计划里一条也不多出；报告体在 preview 与 apply 里都带上这些开关行
- 列表行：投影注册表按 `summaryKeys()` 折叠出的块原样发布、发布抛错不影响克隆、缓存写抛错只记日志且行不带投影块
- 标题：源 durable 标题 + 序号、全角/半角括号递增、已占用标题跳过、V4 校验、消息不变
- 命令路径：preview 不写盘、preview 与 apply 的报告体逐字相同（新建与复用两种预览都是）、preview 预告会复用仍不写盘、apply 创建、apply 复用、attach、busy/inbox、未知参数触发 `followup` 测试替身
- 分离 Session：夹具与回读都走宿主自己的 `checkSessionLog` + `ArraySessionData` + `Session.fromData`，所以每条用例同时覆盖宿主的 header/序号/继承切点校验与 surface 重放

**命令识别与消息入队要分开验证。** Web 根据 `input` 是否存在识别带参数的命令，`hint` 不是参数白名单。`/surface-clone preview` 和 `/surface-clone preview 说明` 都交给插件，只有后者会进入插件的转发分支。

在 DSH 0.3.0-rc.2 的隔离复现中，`execute` 取出 `agent.followup` 后直接调用，丢失了 `ReactLoopAgent.followup` 访问 `this.send` 所需的接收者。命令卡片在异步调用前就报告已发送，实际未入队。现有替身不依赖 `this`，不能验证投递成功；复核时应检查 `next-turn` 入队和警告日志。

尚未自动化的验收（需要真实 Web 宿主）：

- 已连接的 Web 页面立即显示命令创建的会话，以及用 `attach` 重发的旧会话。刷新后仍能找到并打开会话
- 固定模型/预设/工具/运行时输入下，源与目标的下一条相同 prompt 的有效 provider 请求等价
- 真实 provider 路由可用性（源模型必须仍在目标部署中）

## 10. 已实测的真实日志

除合成用例外，用本机 `~/.dsh/sessions` 中的真实 V4 日志（先 zstd 解压）跑过：

| 日志 | 源事件 | surface 节点 | 工具调用/结果 | 结果 |
|---|---:|---:|---:|---|
| 普通多轮（无 compaction） | 286 | 103 | 56 / 56（584,021 字节） | `plan` 消息深等、V4 preflight 通过、真实 JSONL 写盘 + 冷读消息深等 |
| 普通多轮（当前增长到 499 事件） | 499 | 147 | 75 / 75（649,208 字节） | 标题事件加入后 V4 preflight 通过、消息深等、目标 305 事件 / 4 turns / 36 steps |
| 含标准 compaction | 534 | 78 | 36 / 36（37,724 字节） | 1 个 checkpoint 保留、消息深等、V4 preflight 通过、真实 JSONL 写盘 + 冷读消息深等 |
| 含动态工具增删的长会话 | 6,054 | 340 | — | 通过：1 个可见 developer message、33 个工具、`toolHistory()` 深等、V4 preflight 通过 |
| 含图片卸载决策的会话（本机多份，含 seeded fork） | 万级 | 数十至数百 | — | 用宿主真实的 `image/offload` 投影折叠：计划、V4 preflight、`targetMessages` 与回读消息深等均通过；这些日志里被卸载的节点都已被后续压缩遮蔽，可见层没有 `offloaded` 块（物化路径由合成用例覆盖） |

DSH 0.3.0-rc.2 复核（本机真实日志，jsonl + zstd 后端，走 `sessionData.open` + 分离 Session）：多份主会话日志（最多两千余事件）的计划、预检、真实写盘与冷读回验全部通过，回读消息与源逐项相等；被拒绝的只有预期内的形态——子代理会话，以及带未结算 PTC 子调用的会话。

真实日志测试脚本不进入仓库（依赖本机 session 路径）；可重复的合成用例在 `test/surface-clone.test.mjs`。

## 11. 提交前检查

```powershell
pnpm install --no-frozen-lockfile
pnpm run typecheck
pnpm run build
pnpm test
git status --porcelain          # 构建后必须干净
git ls-files lib/index.js lib/types/index.d.ts cordis.patch.yml
pnpm pack --dry-run
```

`pnpm pack --dry-run` 应包含 `lib/index.js`、所有内部 `lib/*.js`、`lib/types/*.d.ts`、`cordis.patch.yml`、`icon.svg`、`locale/*.json`、`package.json`、`README.md`、`LICENSE`。再加本工作区的 payload 断言脚本（声明入口都在载荷里、无空 `files` pattern、没有跟踪文件被静默丢弃）。

显示元数据与准入闸门：

```powershell
# 用宿主自己的 readPluginMeta() 读一次；安装前 parentURL 指向 profile 会返回 undefined
# 安装到 profile 后再跑
node -e "…readPluginMeta…"
node -e "…evaluatePluginCompatibility…"
```

## 12. 后续扩展

- **Web 操作入口**：把 `createSurfaceClone` / `attachExistingClone` 包进有会话访问校验的 Host 操作，前端只提交源 id、预览时的会话游标与操作 id；操作 id 可按源 cut 去重（当前目标 id 已按 cut 确定性生成）。
- **更多 log-only 状态**：todo、goal、子代理目录。复制前要逐个确认其事件不引用旧 seq，且目标投影不会因此矛盾；会话级开关（权限、团队、计划）已按“最后一条记录”的规则处理。
- **当前系列内被遮蔽的工具增删**：需要一种不进入 surface 的 log-only 表示来携带 update，或者证明源的下一次请求也会走同样的 fallback。当前一律拒绝。
