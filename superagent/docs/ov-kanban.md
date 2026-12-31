# 用 OV Kanban 推进目标

`/goal` 是 OVSA 的**目标推进面**，将待办池（`proposed` / `open`）与多轮执行闭环（`active` → `done`）统一在同一张 OV Kanban 看板上。看板只放**有明确验收标准和终点、需要多轮分步验证完成的具体目标**；没有固定终点的长期使命与愿景写在 `SOUL.md` 中，纯时间提醒用 `timer`，单次即刻请求走普通聊天或后台任务（`task`）。

在 OVSA 实例的主人私聊中，有三种常见协作入口：

1. **自然语言直接跟 Router 说**：在主人私聊中直接描述复杂的多步骤目标与验收条件。Router 会自动评估复杂度——单轮即可交付的活走普通后台任务，需要多轮迭代验证的目标会自动调用 `goal` 工具创建并开始推进（如果主人说“先记进待办”，则存为 `open` 不立刻开跑）。后续收到提问或想启动、收入待办、暂停、恢复、取消、修改验收条件或轮数上限时，也可以直接用自然语言回复，由 Router 带精确 `revision` 校验后代为更新。
2. **周期复盘自动提议（`SOUL.md` + `timer`）**：主人可在私聊里创建显式标记 `purpose="goal_review"` 且仅投递给主人（`delivery={mode:"owner"}`）的周期性 `timer` 来复盘愿景与近期进展。到点触发时，Router 可只读查看现有目标并调用 `goal(action="propose")` 提交候选建议（`proposed` 态，附带 `rationale` 说明与使命/愿景的关联，单次最多提议 5 条），随后通知主人拍板。普通定时器或群聊投递定时器默认无权访问私人目标；**复盘定时器永远不能自动启动或修改目标**，只有主人确认后才会开跑。
3. **用 `/goal` 命令或 Web Console 直接管理**：想更直观地查看状态、精确控制轮数或绕过对话直接操作时，发送一条 `/goal` 命令即可：

```text
/goal add --rounds 5 排查 CSV 导入失败的原因，逐项修复。用小样本验证修复，最后运行导入模块的回归测试，给我测试结果和修改清单。
```

返回的 `t1` 是本实例中的任务编号。实际使用时请替换为收到的编号。每轮使用一次普通 Worker 名额，沿用同一工作目录。上一轮提交了进展、验证依据和下一步，并且看板同步成功后，才会继续排队。无需设置定时器。

## 操作

| 私聊命令 | 效果 |
| --- | --- |
| `/goal` | 查看最近 20 个目标和命令用法 |
| `/goal t1` | 查看当前情况、最近进展、问题和看板地址 |
| `/goal todo --rounds 5 <目标>` | 将目标收入待办池（`open`），稍后再启动 |
| `/goal start t1 --rounds 3 说明` | 启动待办（`open`）或建议（`proposed`）目标开始推进 |
| `/goal approve t1` | 认可建议（`proposed`）并收入待办池（`open`），暂不开跑 |
| `/goal pause t1` | 暂停排队或请求停止正在执行的 Worker |
| `/goal resume t1 --rounds 3 已恢复测试环境` | 恢复暂停或受阻的目标，新的一批最多执行 3 轮。轮数和说明都可以省略 |
| `/goal answer t1 只用 staging 环境` | 答复当前问题并继续。可在答复前加 `--rounds 3` |
| `/goal retry t1` | 解决存储问题后重试同步。原来就在等答复、已暂停或已结束的目标会保留该状态 |
| `/goal cancel t1` | 停止推进或驳回建议，保留历史。取消后不能恢复 |

在 [Web Console 的目标页](http://127.0.0.1:3737/#/goals) 先选中同一个实例。页面按“待办”“推进中”“待处理”“已结束”四列展示（OVSA 提议的待确认建议会置顶显示在“待办”列中）。展开“执行记录”可以查看目标原文、答复、最近的验证结果、产出路径、最终结果和 Worker 详情。私聊和 Console 共用同一条记录，页面约每 10 秒刷新一次，编辑中会保留草稿。其他端已经答复时，过期的答复会被拒绝。

实例需要使用 `workers` 调度，配置可用的 Worker 和 OpenViking，并关闭 `EXPERIMENTAL_OV_COMMIT_ONLY`。只有已认证的主人可以在私聊里管理目标。Console 沿用实例的管理权限，写操作需要配置 API Key 并登录，可用 `ovsa console auth` 配置。只读 Console 仍可查看目标，应限制其访问范围。

## 什么时候停下

- 默认每批最多 5 轮，范围为 1 到 50。每次答复或恢复开启新的一批，未指定轮数时沿用上一批设置。界面显示累计已使用轮数和当前累计上限。
- Worker 提出待确认的问题时，可以通过“答复并继续”、`/goal answer` 或在主人私聊直接用自然语言回答（Router 会带精确 `revision` 调用 `goal(action="answer")`）。群聊消息、他人消息或定时任务不能代替主人私聊答复。需要对外发布、发消息或额外权限时，Worker 应停下说明需求，目标指令不会扩大 Worker 的权限。
- 遇到外部阻塞、没有提交有效结果、连续两轮报告同样的结果和下一步，或轮数用完时，自动推进停止。检查工作目录和上一轮结果后，可以在恢复时补充说明。
- 完成整个目标需要 Worker 明确报告已完成、验证依据和最终结果。OVSA 校验报告字段，实际检查由 Worker 执行。如果主人趁某轮正在执行时修改了目标验收条件，旧一轮 Worker 提交的结果只会保留为进展历史而不会直接将目标标为已完成，系统会自动进入下一轮按新验收条件核验。完成、需要答复或自动停止后，守护进程会尝试通知主人的主聊天渠道。未配置可用的私聊渠道时可在 Console 查询。
- 暂停和取消不会撤销已经发生的操作。重启时，已提交的结果会先入账，尚未报告的中断会占用一次轮数。还有余量时，新的 Worker 会先检查现有成果。

## 看板和恢复

OVSA 使用仓库中 [ov-kanban 的任务文件格式](../../agent-plugins/skills/ov-kanban/SKILL.md)，通过本实例的 OpenViking 连接读写私有资源。每个目标对应一个文件。请勿填写密钥、访问令牌或原始日志。

```text
viking://~/resources/kanban/ovsa-<实例 ID>/<日期>-<随机 ID>.md
viking://~/resources/kanban/ovsa-<实例 ID>/archive/<日期>-<随机 ID>.md
```

文件含 `Goal`、`Context`、`Decisions`、`Progress`、`Next`、`Questions` 和 `Log`。最近 10 条进展、决定和操作日志留在主文件，旧条目和被替换的步骤移入追加写入的归档。待确认建议（`proposed`）和待办（`open`）映射为看板的 `open`，暂停和受阻映射为看板的 `blocked`，`ovsa_state` 保留细粒度状态区别。实例的 SQLite 数据库保存调度状态、待同步写入和任务编号。备份或迁移时请同时保留实例数据和 OpenViking 数据。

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

目标复用 `task_report`。只有目标 Worker 的报告包含 `goal.complete`、`goal.evidence` 和未完成时的 `goal.next`。看板的实际写入由守护进程负责。
