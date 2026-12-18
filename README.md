# 会话清理 / Session cleanup

一个 DeepSeek Harness 插件：**删除已归档的会话**（DSH 本身没有删除会话的能力），并清理项目生成过程中留下的 Harness 临时文件。所有删除都先进入**可恢复的隔离区**，项目源码永远不会被碰；只有「清空隔离区」才是永久删除、不可恢复。

A DeepSeek Harness plugin that removes archived Sessions — DSH has no delete verb of its own — plus stale Harness scratch data. Every removal lands in a restorable trash first; only emptying the trash is permanent.

- 仓库 / Repository: <https://github.com/flairamos/dsh-session-del>
- 包名 / Package: `dsh-plugin-session-del`
- 许可证 / License: MIT

## 安装 / Install

在 Harness 的 **设置 → 插件**（Plugin Manager）里选择安装，并填入下面任意一种地址：

| 方式 | 填入的地址 |
| --- | --- |
| GitHub 仓库地址 | `https://github.com/flairamos/dsh-session-del` |
| GitHub 简写 | `github:flairamos/dsh-session-del` |
| 本地开发（绝对路径） | `D:\Projects\dsh-session-del` |

也可以让 Agent 调 `plugin_manager` 的 `install_bundle`，`target` 传同样三种字符串之一。安装后 profile 里记录的依赖形如 `github:flairamos/dsh-session-del`，重启或换会话都仍然生效。

> **网络提示**：安装前 Harness 会用 5 秒超时做一次 GitHub 连通性预检。国内网络对 github.com 的连接时常被重置，若提示 `connection to github.com timed out`，直接重试即可；git 侧的重试通常能成功。

卸载：在插件管理里移除 `dsh-plugin-session-del` 这个 bundle。

## 界面 / What you get

- **设置 → 存储清理**：完整清单。已归档会话（标题、目录、大小、时间）可多选后移入隔离区；隔离区可单批恢复或整体清空；恢复失败的内容会留在隔离区等待重试；临时文件区列出过期目录并可一键移入隔离区；「残留的行」用于清掉"日志真的已不在、页面还显示"的行。
- **侧边栏会话行 “…” 菜单 →「移入隔离区」**：只对已归档的会话显示；点击后先弹出确认提示，确认后才删除一个会话（连同它已归档的子代理会话）。

界面文案跟随 Harness 的界面语言：浏览器半在 `inject` 中等待 `locale` 服务就绪（桌面端该服务要等异步桥接读取完成），再把 `zh`/`en` 字典通过 `locale.register()` 注册进 `session-del` 命名空间；切换语言时词条在读取时取当前语言，界面立即更新，其它语言回退英文。插件元数据在 `locale/en.json`、`locale/zh.json`。Host 返回的拒绝原因带稳定 `code`，由浏览器半翻译，所以中文界面不会再冒出英文报错。

归档与会话归属只读 `workspaceRegistry` 的权威 API（`archivedSessionIds`、`list()`），不再直接解析 `workspace.json`。

## 删除时到底发生什么 / What a delete actually does

1. 服务端强制检查所有被删目标都已归档（归档集合来自 `workspaceRegistry.archivedSessionIds`），客户端无法关闭；从所属的每个 Workspace 里 `detachSession`。
2. 通过 `workspaceRegistry.unarchiveSession` 清掉归档登记（走官方 API，不手改 `workspace.json`）。
3. 把会话日志目录 `~/.dsh/sessions/<workspace>/<session-id>/` 移入隔离区。
4. 把投影缓存 `~/.dsh/storages/session_projcache/sessions/<session-id>.json` 移入隔离区。
5. **已归档的**子代理会话（`parentSession` 指向它的日志）一并连带删除；未归档的后代连同其子树不删除，记为 `skipped`（`not-archived`）。
6. 动任何文件**之前**先原子写入隔离批次的 `manifest.json`（记录原路径、所属 Workspace、原位置、归档状态），再逐项移动；完成后更新阶段，失败时写回回滚状态，不会留下没有清单的残留批次。

特殊情况：

- **文件已经不在、只剩归档登记**：不产生隔离批次，只清掉登记，结果里记为 `cleaned`。设置页会把这类行标成「文件已不在」。
- **拒绝删除**：会话没有归档（服务端强制，`requireArchived: false` 已移除），或会话正在运行/状态无法确认（`agent.status !== 'idle'`），或后代链超过安全上限（此时整个超出上限的家族都不处理，`descendant-limit`）。
- **部分失败**：`detachSession`、`unarchiveSession`、恢复时的重新挂载与重新归档失败都会作为错误/警告返回；恢复时有失败项的批次不会删除，成功项会从清单移除并标为 `partial`。
- **行立刻消失**：删除成功后 Host 通过 `ctx.emit('api-session/removed', id)` 广播；恢复成功后浏览器半重新读取状态并重放其余移除。见下节。

## 为什么驻留内存的会话也能消失 / Why a resident Session still leaves the list

`ctx.remote.session.list` 是 live-preferred 的：一个在本进程里被打开过的会话（Agent 还驻留在内存，状态 `idle`）即使日志已经被移走，Host 仍会把它列出来，而行首标题会退化成占位文本、分组掉进「未分组」。插件的 `ctx.sessions` / `ctx.agents` 都没有「逐出某个 Agent」的公开能力，因此只能在**呈现层**让它消失：

- 每次删除后，Host 把「隔离区 manifest 里出现的会话 id」通过 `ctx.emit('api-session/removed', id)` 广播一次；这正是 Session 控制器自己移除会话时用的通道（`@deepseek-ai/dsh-api-remotes` 把它转发给页面，客户端 `handleSessionRemoved` 会从列表里删除该行）。恢复不会广播被恢复的会话。
- 页面重新加载后，浏览器半会在启动约 2.5 秒后再请求一次 `replayRemovals`，所以刷新页面也不会让这些行回来；`replayRemovals` 会重新检查磁盘，已经被重新创建的日志不会再被隐藏。
- 残留行的判定会先确认持久化列表和其它位置都找不到该会话的磁盘日志；只有确实缺失才视为残留，并可按「从列表移除」让 Host 重新验证后广播。
- 会话被恢复后，它不再出现在任何 manifest 里，并从当前进程的移除记录中清除，自然也不再被广播。

## 已知限制 / Known limitations

- **重启前 Host 仍是权威**：上面那条只影响页面呈现。若在此期间又打开一次 Harness，Host 的 `session.list` 会再次包含该驻留会话，然后由插件重新广播移除；真正让它从 Host 列表消失仍要等进程结束。
- **升级后刷新一次页面**：浏览器半是随页面加载的，插件更新（或首次安装）之后需要刷新一次 Harness 页面，新的 client 代码才会生效。

## 诊断 / Diagnostics

`POST /dsh-session-del/rpc`（仅接受同源浏览器请求：`Content-Type: application/json`、`x-dsh-cleanup: 1`，且 `Origin`/`Referer` 必须与本机 Host 一致）：

- `{"action":"state"}`：返回归档清单、隔离批次、过期临时目录与残留行。
- `{"action":"replayRemovals"}`：重新广播隔离区与本进程移除记录里仍缺失日志的会话，返回本次广播了几个身份。
- `{"action":"announceRemoved"}`：由 Host 重新检查残留行并广播，返回本次广播了几个身份；客户端不能指定任意会话 id。
- 其余写操作：`deleteSessions`、`restore`、`emptyTrash`、`purgeTemp`，均带稳定错误 `code` 供界面本地化。

## 隔离区 / Trash

```
~/.dsh/trash/session-del/<批次时间戳>/
├── manifest.json        # 恢复所需的原始路径与归属
├── sessions/<session-id>/session.v4.jsonl.zstd
├── projcache/<session-id>.json
└── temp/<临时目录名>/
```

- **恢复**：先校验 manifest 的版本（兼容旧版 `version: 1` 与当前 `version: 2`）、`kind`、`batchId` 以及每个条目路径都限制在 `sessions`、`projcache`、系统临时目录和当前隔离批次内，再把文件搬回原处，重新挂回原 Workspace（含原位置），并恢复归档状态。成功恢复的项从清单移除；有失败项的批次保留为 `partial`，可稍后重试。
- **清空隔离区**：`rm -rf` 整个 `trash/session-del`，这是唯一真正永久、不可恢复的删除。

## 临时文件的范围 / Scratch-file scope

只清理操作系统临时目录里、**整个目录树超过 6 小时未改动**的 Harness 目录（检查所有后代的最新 mtime，不跟随符号链接；任何子文件被改动都会让该目录继续保留）：

- `dsh-spill-*`（工具输出溢出）
- `dsh-workspace-changes-*`（工作区变更记录）
- `dsh-subprocess-*`（子进程临时文件）

刻意**不**动：`dsh-acl-*`（沙箱 ACL 锁）、`~/.dsh/attachments`、`~/.dsh/cache`、任何项目目录内的文件。

## 实现要点 / How it is wired

- Host 半在 `ctx.webServer` 上注册一条同源 JSON 路由 `POST /dsh-session-del/rpc`，随插件装卸而生效；请求必须带 `x-dsh-cleanup: 1` 头并匹配 `Origin`/`Referer`，跨站请求因此被拒绝。
- 所有请求（读写）在进程内串行执行，并通过 `<home>/trash/session-del.lock` 文件锁跨进程串行；锁有超时与过期清理，避免恢复与旧内容广播互相竞争。删除前与每项移动前都会重新检查会话状态和归档状态。
- 根目录不是写死的：优先从 `sessionPersistence` 的快照路径反推 `~/.dsh`，其次 `DSH_PROFILE_DIR`、`DSH_HOME`、`~/.dsh`。
- 迁移用 `rename`，跨卷时退化为复制到暂存名后再重命名并删除源。
- manifest 通过同目录临时文件 + `rename` 原子写入；恢复前校验 schema 与所有路径边界。
- 打包元数据在 `package.json` 的 `dsh` 字段：`dsh.bundle.patch` 指向 `cordis.patch.yml`，`dsh.client` 声明浏览器半。

## 开发 / Development

```powershell
# 改了代码想让本机立刻生效：用绝对路径装回来（链接，不复制）
plugin_manager install_bundle target=D:\Projects\dsh-session-del
```

链接安装后改动是即时可见的（Host 半重载插件、Client 半刷新页面）；从 GitHub 安装的是快照，更新需要重新安装。

## 卸载后 / After removal

隔离区不会自动删除，需要时可手动删 `~/.dsh/trash`。
