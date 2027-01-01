# 用 OV Kanban 推进目标

`OV Kanban` 是 OVSA 的**多轮任务推进面**，将待办池（`proposed` / `open`）与多轮执行闭环（`active` → `handing_off` → `done`）统一在同一张看板上。看板只放**有明确验收标准和终点、且下一步必须依赖上一轮排查或实验结果才能决定的工作**；步骤提前就能写死的修改、排查、测试、普通外部操作和普通重启一律走普通后台任务（`task`），没有固定终点的长期使命与愿景写在 `SOUL.md` 中，纯时间提醒用 `timer`。

在聊天里，多轮任务已经合并进主人私聊的 `/tasks`（不再有独立的 `/goal` 列表或详情卡片，`/help` 也不再单列 `/goal`）。群里的 `/tasks`、`/task`、`/status` 不会展示或泄露私聊多轮任务。日常确认只说交付物与验证项，提问、受阻说明和最终结果只发简短纯文本正文；编号、轮数、验收条件、进展、交接状态和操作按钮统一收在 `/tasks <编号>` 详情卡和 Web Console 中。

在 OVSA 实例的主人私聊中，有三种常见协作入口：

1. **自然语言直接跟 Router 说**：在主人私聊中直接描述需要看上一步结果再决定下一步的目标与验收条件。Router 会自动调用 `goal` 工具创建并开始推进（如果主人说“先记进待办”，则存为 `open` 不立刻开跑）；常规改代码测完、普通外部操作和普通重启会继续走普通任务。后续收到提问或想启动、收入待办、暂停、恢复、取消、修改验收条件或轮数上限时，也可以直接用自然语言回复，由 Router 带精确 `revision` 校验后代为更新。
2. **周期复盘自动提议（`SOUL.md` + `timer`）**：主人可在私聊里创建显式标记 `purpose="goal_review"` 且仅投递给主人（`delivery={mode:"owner"}`）的周期性 `timer` 来复盘愿景与近期进展。到点触发时，Router 可只读查看现有目标并调用 `goal(action="propose")` 提交候选建议（`proposed` 态，附带 `rationale` 说明与使命/愿景的关联，单次最多提议 5 条），随后通知主人拍板。普通定时器或群聊投递定时器默认无权访问私人目标；**复盘定时器永远不能自动启动或修改目标**，只有主人确认后才会开跑。
3. **用 `/tasks` 卡片、命令或 Web Console 直接管理**：想更直观地查看状态、精确控制轮数或绕过对话直接操作时，发 `/tasks`（旧 `/goal` 列表和详情入口会自动跳转过来），或直接使用 `/goal add` / `/goal todo` 等纯文本快捷命令：

```text
/goal add --rounds 5 排查 CSV 导入失败的原因，逐项修复。用小样本验证修复，最后运行导入模块的回归测试，给我测试结果和修改清单。
```

返回的 `t1` 是本实例中的任务编号。实际使用时请替换为收到的编号。每轮使用一次普通 Worker 名额，沿用同一工作目录。上一轮提交了进展、验证依据和下一步，并且看板同步成功后，才会继续排队。无需设置定时器。

## 操作

| 私聊命令 | 效果 |
| --- | --- |
| `/tasks`（或 `/goal`） | 打开统一任务卡（按进行中、等待回复、已暂停、待办、最近结束分组） |
| `/tasks t1`（或 `/goal t1`） | 查看验收条件、每轮进展、答复记录、交接状态及带版本校验的操作按钮/表单 |
| `/tasks pause t1` | 暂停排队、停止正在执行的 Worker，或取消未执行的交接 |
| `/tasks resume t1 --rounds 3 已恢复测试环境` | 恢复暂停或受阻的任务，新的一批最多执行 3 轮。轮数和说明都可以省略 |
| `/tasks answer t1 只用 staging 环境` | 答复当前问题并继续（若挂有待审批交接单，则把交接单转给主对话而不直接唤醒 Worker） |
| `/tasks start t1 --rounds 3 说明` | 启动待办（`open`）或建议（`proposed`）任务开始推进 |
| `/tasks approve t1` | 认可建议（`proposed`）并收入待办池（`open`），暂不开跑 |
| `/tasks retry t1` | 解决存储问题后重试同步。原有状态会保留 |
| `/tasks stop t1` | 停止推进、取消未执行交接或驳回建议，保留历史。取消后不能恢复 |
| `/goal add --rounds 5 <目标>` | 纯文本快捷创建并立即推进，每批 1–50 轮 |
| `/goal todo --rounds 5 <目标>` | 纯文本快捷收入待办池（`open`），稍后再启动 |

卡片上的操作按钮与回复表单都带有状态版本（`rev`）校验，点旧卡片不会误覆盖新状态；私聊里的 `/tasks answer`、`resume`、`start` 参数不会写入共享路由日志。

在 [Web Console 的目标页](http://127.0.0.1:3737/#/goals) 先选中同一个实例。页面按“待办”“推进中”“待处理”“已结束”四列展示（OVSA 提议的待确认建议会置顶显示在“待办”列中）。展开“执行记录”可以查看目标原文、答复、最近的验证结果、产出路径、最终结果和 Worker 详情。私聊和 Console 共用同一条记录，页面约每 10 秒刷新一次，编辑中会保留草稿。其他端已经答复时，过期的答复会被拒绝。

实例需要使用 `workers` 调度，配置可用的 Worker 和 OpenViking，并关闭 `EXPERIMENTAL_OV_COMMIT_ONLY`。只有已认证的主人可以在私聊里管理目标。Console 沿用实例的管理权限，写操作需要配置 API Key 并登录，可用 `ovsa console auth` 配置。只读 Console 仍可查看目标，应限制其访问范围。

## 什么时候停下

- 默认每批最多 5 轮，范围为 1 到 50。每次答复或恢复开启新的一批，未指定轮数时沿用上一批设置。界面显示累计已使用轮数和当前累计上限。
- Worker 提出待确认的问题时，可以通过“答复并继续”（若带待批交接单则显示“答复并交接”）、`/tasks answer` 或在主人私聊直接用自然语言回答（Router 会带精确 `revision` 调用 `goal(action="answer")`）。群聊消息、他人消息或定时任务不能代替主人私聊答复。
- 需要 Router 执行外部动作或重启时，Worker 必须在 `task_report` 中附带结构化 `handoff`（`kind` 为 `restart` 或 `external_action`，含 `target`、`action`、可选 `payload` 和 `needs_approval`），不要只在纯文本里写“请重启/请发布”。需要主人确认时用 `state="needs_user"` 和 `needs_approval=true`；仅在已有明确授权时用 `state="done"`、`goal.complete=false` 和 `needs_approval=false`。目标进入 `handing_off` 后通过 Router 信箱投递 `[goal handoff]`（重启跨崩溃保留），由 Router 用 `goal(action="handoff_result")` 单次认领与回填：同一交接单只允许认领一次；暂停、取消或修改验收条件会自动作废未执行交接；重启在 `restarting` 时记录 `boot_id`，新进程启动且 `boot_id` 变化后自动标为完成并唤醒 Worker 复检；其他外部操作若完成前中断，会自动停在受阻状态并提醒核实，避免盲目重做。
- 遇到外部阻塞、没有提交有效结果、连续两轮报告同样的结果和下一步，或轮数用完时，自动推进停止。检查工作目录和上一轮结果后，可以在恢复时补充说明。
- 完成整个目标需要 Worker 明确报告已完成、验证依据和最终结果。OVSA 校验报告字段，实际检查由 Worker 执行。
- 执行中修改验收条件时，旧轮次的证据和产出会保留在历史中。旧问题、阻塞、下一步和完成判断不再生效。还有剩余轮数时，下一轮按新条件检查。若目标在等待答复、受阻或交接中，修改验收条件会取消待执行交接并将它暂停，需手动恢复。只调整轮数会保留当前问题。
- Worker 提交本轮最终报告后有 30 秒退出。超时后 OVSA 收回本轮权限并请求终止进程，确认退出后才释放名额、处理报告。这个时限不计入正常工作或进度汇报时间。
- 完成、需要答复或自动停止后，OVSA 在看板同步成功后通知主人。私聊目标缺失或连接器离线导致首次通知未发出时，系统依次等待 5 秒、30 秒、2 分钟、10 分钟，之后每小时重试。若发送结果不明，由发件箱按渠道的幂等规则处理。问题送达后不会自动催办，未收到答复时目标会一直等待，不占用 Worker 名额。也可在 Console 主动查看和答复。
- 若无法创建工作目录，目标保留编号并显示为受阻，不消耗轮数。排除路径冲突或权限问题后再恢复。后续任务可继续使用新的编号。
- 暂停和取消不会撤销已经发生的操作。重启时，已提交的结果会先入账，尚未报告的中断会占用一次轮数。还有余量时，新的 Worker 会先检查现有成果。

## 看板和恢复

OVSA 使用仓库中 [ov-kanban 的任务文件格式](../../agent-plugins/skills/ov-kanban/SKILL.md)，通过本实例的 OpenViking 连接读写私有资源。每个目标对应一个文件。请勿填写密钥、访问令牌或原始日志。

```text
viking://~/resources/kanban/ovsa-<实例 ID>/<日期>-<随机 ID>.md
viking://~/resources/kanban/ovsa-<实例 ID>/archive/<日期>-<随机 ID>.md
```

文件含 `Goal`、`Context`、`Decisions`、`Progress`、`Next`、`Questions`、可选 `Handoff` 和 `Log`。最近 10 条进展、决定和操作日志留在主文件，旧条目和被替换的步骤移入追加写入的归档。待确认建议（`proposed`）和待办（`open`）映射为看板的 `open`，交接中（`handing_off`）、暂停和受阻映射为看板的 `blocked`，`ovsa_state` 保留细粒度状态区别。实例的 SQLite 数据库保存调度状态、待执行交接记录、待同步写入和任务编号。备份或迁移时请同时保留实例数据和 OpenViking 数据。

本功能由 OVSA 调度。查看文件时可将兼容工具的 `OV_KANBAN_ROOT` 指向 `viking://~/resources/kanban`。请勿对 `ovsa-<实例 ID>` 运行另一个看板循环或直接编辑托管文件。通用写入和资源导入工具会拒绝写进该目录。任意外部看板文件不会自动加入 OVSA 的执行队列。

同步报错时先检查 OpenViking 连通性、身份、权限和文件是否被改动。OVSA 在获得执行名额时重新核对文件，写入前核对内容，在服务端提供版本号时还使用版本前置条件。发现冲突不会直接覆盖。请保留外部改动的副本，核对并恢复到最后一次成功同步的内容，再重试同步。旧版本服务端缺少版本号时尤其要避免并发编辑。私聊里显示的“已完成（同步中）”表示本地已记录结果，等同步完成后才会发出完成通知。

## OVSA 提供的 OpenViking 工具

下表适用于本仓库的 `workers` 模式，实际可用性还取决于实例配置、调用方身份和服务端检索能力。

| 工具 | 谁可以调用 | 用途 |
| --- | --- | --- |
| `openviking_find` | Router、Worker | 按语义查找记忆、资源和技能 |
| `openviking_search` | Router、Worker | 语义、关键词、`grep` 文字或正则搜索、`glob` 文件名匹配 |
| `openviking_read` | Router、Worker | 读取摘要、概览、分页正文或元数据 |
| `openviking_list` | Router、Worker | 列出目录或递归查看目录树 |
| `openviking_download` | Router、Worker | 将技能中的文件或整个技能包下载到工作区 |
| `read_openviking_session_context` | Router、Worker | 查阅当前或历史会话的归档上下文 |
| `openviking_add_resource` | Router | 导入 URL 或工作区内的文件 |
| `openviking_manage_skill` | Router | 依据主人指令添加或删除私有技能 |
| `openviking_remember` | Router | 按消息发送者记录、更新或忘记偏好 |
| `openviking_write` | Router | 按授权替换或追加内容。定时任务仅可写指定记录 |

目标复用 `task_report`。只有目标 Worker 的报告包含 `goal.complete`、`goal.evidence`、未完成时的 `goal.next` 以及可选的结构化 `handoff`。看板的实际写入由守护进程负责；Router 只在 `[goal handoff]` 交接单到达后通过 `goal(action="handoff_result")` 认领和回填。
