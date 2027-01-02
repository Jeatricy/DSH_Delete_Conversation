# DSH_Delete_Conversation

为 **Windows 版 DeepSeek Harness (DSH)** 增加永久删除对话功能。支持中文、英文和 DSH 的明暗主题。

在对话列表中，点击归档按钮右侧的**垃圾桶**，或打开**更多 → 删除对话**。不支持悬停的设备可能只显示「更多」。核对对话标题并确认后，插件会停止运行中的任务，永久删除所选对话的本地记录。取消不会执行删除。

## 安装

打开 DSH 的 **插件 → 安装第三方插件**，在安装来源中输入：

```text
https://github.com/Jeatricy/DSH_Delete_Conversation
```

点击「安装」，完成后点击「立即启用」。若 DSH 提示需要重启，按提示重启；其余情况刷新界面后即可使用。

也可以从 [Releases](https://github.com/Jeatricy/DSH_Delete_Conversation/releases) 下载 `.tgz` 安装包，将其绝对路径填入同一安装窗口。解压或克隆仓库后，填写包含包清单的本地目录也可以安装。插件已经包含浏览器构建产物，使用者无需安装 Node.js 或运行构建命令。

卸载时在 DSH 插件管理中卸载「永久删除对话」。删除过的对话无法通过卸载插件恢复。

## 删除范围

删除以单个对话 ID 为单位，包含：

- 对话日志目录中的消息、工具记录、检查点、备份及该目录内的其他数据。
- 投递目标为该对话的定时任务，包括已停用的任务。
- 工作区中的对话引用、置顶和归档标记。
- 对应的投影缓存、缓存备份、支持格式的旧版缓存记录、搜索索引和运行时引用。

若共享的旧版缓存损坏或格式未知，插件会保留该文件，并在界面提示；不会猜测其结构或删除其他对话的数据。以往 DSH 进程的临时目录无法可靠归属当前实例，因此只清理当前实例中可明确归属的临时输出。

**保留**工作目录里的项目文件，以及可能被其他对话共用的内容寻址附件。删除对话不是删除项目目录，也不会递归删除无关对话。已有导出文件和外部备份不在插件管理范围内。

后代会话的处理随 DSH 版本规则不同：在 0.2 / 0.3 上只删除所选对话，**保留其所有后代会话**；在 **0.4.0-rc.2** 上遵循官方 `workspaceRegistry.deleteSession` 的删除集合——连同删除所选根会话的 `subagent`（子智能体）和 `side` 后代，保留普通分支和 `rewind` 后代（`preservedDescendants` 统计实际保留的后代数量）。所有版本均不支持从菜单单独删除子智能体会话（提示从父对话删除）。

这是应用层面的永久删除，不提供恢复入口，也不承诺磁盘介质的取证级擦除。

## 兼容性与实现

Windows 版支持 **DSH 0.2.1-rc.3、0.2.1-rc.5、0.2.2-rc.1、0.2.2-rc.3、0.2.2-rc.5、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3 和 0.4.0-rc.2**。包清单逐一列出支持的版本。

**0.4.0-rc.2（1.0.9）** 修复删除后长时间卡顿并补齐对话记录本体在新搜索索引中的清理。卡顿根因：DSH 0.4 默认把旧版 `sessionQuery` 以 `path: ':memory:'`、`openAt: 'never'` 挂载，只供不需要全文索引的调用方使用；1.0.8 却在清理阶段无条件调用 `_ensureReady()` / `_reconcile()`，导致每次删除都把全部剩余会话日志重新读取并建入一次性内存 FTS 索引，完成后即丢弃。真实配置的隔离副本（54 个项目目录、203 个会话日志、约 180 MB 压缩日志）上实测：删除 1 个冷会话总耗时约 **50.3 秒**，其中 50.05 秒都在 `query._reconcile`，真正的 `workspace.deleteSession` 只有约 0.16 秒。1.0.9 仅在索引已经打开或配置为磁盘路径时才执行对账；默认的 `:memory:` + `never` 配置不再打开或重建该索引，同一副本实测删除请求降到约 **0.27 秒**。

记录本体方面：会话目录（JSONL 日志及目录内的检查点、备份等附加文件）仍由官方 `workspaceRegistry.deleteSession` 整目录移除；插件的周边清理仍覆盖投影缓存、`.bak`、旧版共享缓存记录、`sessionQuery`、定时任务和当前实例的 spill 目录。1.0.9 额外清理 DSH 0.4 实际使用的 `ctx.sessionSearch`（`cache/session-search/*.sqlite`）：官方删除不会通知该索引，默认配置下它会在后续搜索或更新时才对账；插件在删除成功后通过该索引持久化源的事务接口立即移除已删会话的记录（`sessions`、`stored_sessions`、`docs`、`paths`、`titles` 等表），不再等待后台刷新。该清理只针对本次成功删除的会话 ID，不扫描或改写项目目录、附件目录和其他会话的数据。

**0.4.0-rc.2（1.0.8）** 改用 DSH 新增的官方永久删除接口 `workspaceRegistry.deleteSession(sessionId)`：插件在删除期间只对目标集合施加门禁（`agent/pre-step` 拒绝新步骤、阻止同名会话重新进入注册表或写入新日志），并在官方 `workspace/session-stop`（参数 `{ sessionIds }`）监听中释放仍处于活动状态的 Agent 句柄（运行 `agentLoop.scope` / `agentLoop.lifecycle` 清理，关闭数据写句柄并从 `agents`/`sessions` 脱离），随后由官方接口按 `SessionPersistence.reserveDeletion` 写锁删除 JSONL 记录、更新工作区/置顶/归档索引并广播 `workspace/session-deleted`，全程**不触发归档**（不清理 Git 工作树）。随后插件补充清理官方删除不处理的周边数据：投递目标为已删会话的定时任务（在定时队列中经 `removeRows` 移除）、`session_projcache` 缓存行与时间戳 `.bak` 备份及兼容格式的旧版缓存记录、`sessionQuery` 缓存与 SQLite 索引对账、当前实例的 spill 临时目录，并对冷删除项补发 `api-session/removed` 以刷新客户端列表。若历史已物理删除但某一项周边清理失败，适配器在结果中返回 `warnings`，界面弹出完成提示并列出未能完成的清理项，而不是反复重试已不存在的会话。初始化时插件检查 `deleteSession`、`capabilities().delete`、`reserveDeletion` 及所需服务结构，任一缺失即拒绝加载，不修改宿主方法。

**0.2 / 0.3（1.0.7 及之前路径）** 没有公开的永久删除 API，插件会检查宿主内部结构，找到 DSH 自身的单对话生命周期清理函数，再执行停止、等待空闲、关闭写入和清除记录。在 DSH 0.3.0-rc.1、0.3.0-rc.2 和 0.3.0-rc.3 上通过 `workspace/session-stop` 请求停止活动，不调用归档操作，避免触发归档时的 Git 工作树清理。停止失败时不会继续删除对话记录。旧版保留原有归档停止流程，工作树清理仍受相应版本的归档规则约束。确认框打开后不能切换删除目标，客户端仅接受对应会话的明确成功结果。

初始化时，适配器检查 Loader 中以下七个包的所有活跃条目：`dsh-agent-loop`、`dsh-session-persistence-jsonl`、`dsh-workspace`、`dsh-session-projection-cache`、`dsh-session-query-sqlite`、`dsh-storage-domain`、`dsh-storage-json`（均位于 `@deepseek-ai` 命名空间）。各条目必须有所属 Loader 树的上下文，包名必须匹配，版本必须一致且在支持列表中。同一包在不同活跃树中的副本也会逐一检查。

包定位优先使用活跃 Loader 的 ESM 解析器，按官方 `internal.version` 的 v1/v2 签名调用 `resolveSync`，从解析到的 Host 模块路径向上寻找对应包清单。只有没有内部解析器时，才使用所属树上下文的 `createRequire` 回退。内部解析失败、未知签名、非文件模块、缺失或损坏的清单均安全拒绝，不改用可能指向另一副本的解析结果。随后仍检查服务方法、缓存结构和单对话生命周期；不兼容时不会开始删除。

DSH 0.2.2-rc.1 将定时任务改为宿主级管理，0.2.2-rc.3、0.2.2-rc.5、0.3.0-rc.1、0.3.0-rc.2、0.3.0-rc.3 和 0.4.0-rc.2 沿用按目标投递与队列删除（`catalog` / `removeRows`）的模型。插件在定时服务的写入队列中按投递目标查找并删除任务（`0.4.0` 上还匹配 `new_once` 等目标上的 `target.sessionId`）。若所删对话曾参与创建或编辑一个投递到其他对话的任务，该任务会保留。

对照源码确认的关键接口如下；这些是源码核对证据，不能替代桌面端集成复验：

| 接口 | 官方实现与适配依据 |
| --- | --- |
| 生命周期 | `dsh-agent-loop/lib/index.js` 的 `agentLoop.scope(id)` / `agentLoop.lifecycle(id)` 调用取消、等待空闲、释放 scope、关闭写入句柄及解除注册；Cordis 保存带标签的 effect 元数据。 |
| 写锁与存储 | JSONL 的 `open(id, 'write')` 获取独占写权限；Windows 使用内核信号量，允许持锁删除单对话目录。投影缓存使用 `session_projcache` 的 per-record 布局及队列，SQLite `_reconcile` 清理失去存储来源的索引记录。 |
| 版本与加载 | `dsh-app-boot` 使用 semver 检查 `engines.dsh`；`cordis-plugin-loader/src/internal.ts` 定义 v1/v2 解析签名，`dsh-client-modules/lib/index.js` 优先沿 Loader 解析结果定位包清单。 |
| 前端与传输 | workspace 提供现用插槽及属性；connection 的精确 Fetch 路由在调用插件前拒绝非所有者，浏览器 `rpc.call` 的请求/响应信封与插件一致。 |
| 浏览器产物 | `dsh-client-modules` 接受 `exports["./client"]` 与 `window.__ModuleLoader__.load({ id, factory })`；现有构建脚本和包内 `dist/client.js` 使用该格式。 |

- 按钮使用正式插槽 `sidebar.workspaces.session.row.action`，顺序为 150，位于归档 (100) 与置顶 (200) 之间。
- 对话菜单使用 `sidebar.workspaces.session.menu.item`。
- 确认框使用 `shell.overlay` 和原生模态对话框，支持键盘与焦点恢复。
- 删除接口使用 DSH 的 `connection` 通道，继承现有认证和 Host/Origin 检查，并额外要求调用者是所有者且明确确认删除。
- 删除前检查路径、写入锁和生命周期。不会修改 DSH 安装文件，也没有后台 HTTP 服务或运行时 npm 依赖。

升级 DSH 后，请先检查本仓库的兼容版本说明。

## 开发

开发和测试需要 pnpm，以及满足 **`^22.22.2 || ^24.15.0 || >=26.0.0`** 的 Node.js（例如 22.22.2 或 24.15.0 及其同主版本更新）。这是锁文件中 jsdom 30.1.3 及相关依赖的实际要求；不能把任意 Node 22 都视为可运行测试的环境。插件运行时不安装这些开发依赖，`engines.node` 仍为 `>=22`，实际使用受支持 DSH 自带的 Node。

常规测试使用合成服务和临时文件夹具。版本回归测试通过临时包清单及真实 Node 包解析进入生产校验路径，覆盖九个受支持版本、未知版本、上下文缺失、混合版本、多活跃树、ESM v1/v2 解析和结构拒绝。客户端测试加载构建产物，修改前端或翻译后请先运行 `pnpm build`。

1.0.9 在 Windows DSH 0.4.0-rc.2（Node 24.22.3 / Electron 44.11.5）上通过了 [桌面集成测试](./test/desktop.cjs)：96 项单元测试（含 `0.4.0` 原生删除集合、实时句柄释放、锁占用安全拒绝与重试、真实 `.bak` 与旧版缓存清理、禁用内存查询索引不重建、新 `sessionSearch` 索引记录清除）全部通过。在临时 `DSH_HOME` 中挂载安装版的宿主服务与 `session-search-sqlite` 后，经 Connection 的 Fetch 路由验证：非所有者、未确认和直接删除子会话被拒绝；删除前新旧搜索索引都能检索到运行中回复；删除**正在运行**的对话后其会话目录（JSONL 日志及额外记录文件）、writer、Agent 与 Session 注册、所属子智能体、目标定时任务、缓存 `.bak` 文件、旧 `sessionQuery` 条目以及新 `sessionSearch` SQLite 中的会话行均被清除且不触发归档，同时保留无关会话、`rewind` 后代、其他定时任务、其他 `.bak` 文件和项目文件。该测试不连接正在运行的桌面会话。

在 DSH 桌面终端的 PowerShell 中，可从仓库根目录单独运行该测试：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
& $env:DSH_NODE_EXECUTABLE test/desktop.cjs 2>&1 | Out-Host
```

1.0.5 使用 Windows DSH 0.3.0-rc.1 自带的 Node 24.22.3，在临时 `DSH_HOME` 中加载真实宿主服务，以测试 Loader 条目解析安装包。经 Connection 的 Fetch 路由验证：非所有者、未确认和直接删除子会话的请求被拒绝；已加载会话和冷会话均可删除，目标的活动和暂停任务被清理，其他会话、子会话、无关任务和项目文件保留。该验证不涉及用户会话，也不替代桌面界面实测。

1.0.4 支持 DSH 0.2.2-rc.5。使用 Windows DSH 0.2.2-rc.5 自带的 Node 24.21.0 在临时 `DSH_HOME` 中加载真实宿主服务，验证了冷对话删除、已加载对话的生命周期释放、目标对话的活跃和暂停任务清理，以及其他任务、对话、子对话和项目文件的保留。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm check
pnpm test
pnpm pack --pack-destination artifacts
```

主要实现：

- [index.js](./index.js)：Host 插件入口、认证与请求校验。
- [src/host-adapter.js](./src/host-adapter.js)：DSH 生命周期与存储适配。
- [src/client.js](./src/client.js)：删除按钮和确认界面。
- [scripts/build-client.mjs](./scripts/build-client.mjs)：生成 DSH 模块加载格式的浏览器产物。
- [test](./test/)：生命周期、删除边界、请求验证与交互测试。

浏览器产物提交在 [dist/client.js](./dist/client.js) 中，修改前端后需要重新运行 `pnpm build`。已安装插件的代码更新可能需要重新安装并重启 DSH，不应假设刷新一定能替换 Host 模块。

## License

[MIT](./LICENSE)。插件图标为本项目原创。
