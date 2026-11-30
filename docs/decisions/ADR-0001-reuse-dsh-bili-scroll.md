# ADR-0001：B 站能力复用 `dsh-bili-scroll` 作为底座

- 状态：已接受（Accepted）
- 日期：2026-11-28
- 决策人：谨旸
- 关联：设计文档 §6.5 `dafeiyu-bili`；§10 风险表（第三方插件供应链）

> 当前有效决策：以本文末尾修订为准，**原生为主，本期不自建评论审批**。下方原始正文中“自建审批闸门”和“评论一律走我方审批闸门”属于已被覆盖的历史方案，不代表系统已具有审批能力。实现与投递验收状态见 [项目主清单](../project-checklist.md)。

---

## 背景

MVP3 需要给「大肥鱼」加上 B 站能力（设计文档 R3：能搜索/读取视频信息与评论、可产出日报）。
设计文档 §6.5 提出两条路线：**① 直接复用生态插件 `dsh-bili-scroll`；② 自研薄封装 B 站公开 API**。
用户明确选择：**复用 `dsh-bili-scroll`**。

## 决策

**采用 `dsh-bili-scroll` v2.0.2 作为 B 站能力底座**，我方只做：
1. 安全配置（守住「不随意评论」）；
2. 把它的产物（日报 / 待评论）桥接到 QQ 通道；
3. 自建「评论审批闸门」。

## 备选方案与取舍

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **A. 复用 `dsh-bili-scroll`** | 开箱即用：搜视频/读字幕/抽帧/写日报/评论全覆盖；跑在专用沙箱 profile（无文件系统/命令/联网）；自带人设框；MIT 许可 | 第三方供应链风险；依赖 Python/uv；接口随版本变动 | **采用** |
| B. 自研薄封装 B 站公开 API | 完全可控、无供应链风险 | 需自行实现搜索/字幕/评论/登录/风控；工作量大 | 弃用（本期） |
| C. 自研 + 参考其 MCP | 折中 | 仍需自建大量细节 | 保留为未来备选 |

## 关键事实（实测确认）

- 版本：`dsh-bili-scroll@2.0.2`，注册进 `web` profile 的 `dsh.profile.bundles`。
- 家目录：`$DSH_HOME/bili-duty/`（本机 `d:\DaFeiYu\.dsh\bili-duty\`）；配置 `config.json`，报告 `out/<日期>.md`，日志 `duty.log`。
- 内置 `bilibili-mcp`（MIT，AGI_Ananas）：提供搜索/字幕/评论/**发评论**能力。
- **默认安全姿态**：`autoComment=false`、`replyToComments=false`、`dmMode='only'`（只私信不评论）—— 与用户「不随意评论」要求一致。
- 提供 HTTP API：`/api/bili-duty/{status,config,run,install,verify,...}`（挂载在 DSH Web 端口）。

## 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 第三方供应链 | 代码执行风险 | 锁版本 `2.0.2`；来源为官方 GitHub Release tgz；保留 LICENSE/NOTICE；新增依赖即本 ADR 记录 |
| 拿用户号发评论 | 违反用户意愿 / B 站风控 | **保持自动评论关闭**；评论一律走我方审批闸门 |
| 个人号协议 / 风控 | 封号 | 只读为主；控频；文档明示风险 |
| 依赖 Python/uv | 安装链路 | 插件自带 uv 下载 + sha256 校验；本机已有 Python 3.13 |
| 接口随版本变动 | 桥接失效 | 桥接只依赖稳定的 HTTP API + 报告文件；版本升级时回归 |
| 提示词注入（字幕/评论塞指令） | 越权 | 插件在专用 profile 沙箱内运行（无文件系统/命令/联网），并已写死红线 |

## 许可与署名

`dsh-bili-scroll` 为 MIT；内置 `vendor/bilibili-mcp/` 为 MIT（Copyright (c) 2026 AGI_Ananas）。
保留原 `LICENSE` / `NOTICE.md` / `CONTRIBUTORS.md`，不修改、不再分发。

## 后果

- 正面：快速获得可用的 B 站日报与检索能力；把精力集中在「QQ 桥接」与「评论闸门」两个差异化点。
- 负面：引入第三方依赖与 Python 运行时；需随上游版本做回归。

---

## 修订（2026-11-28 追加）：评论闸门方向调整

**从「本期自建评论审批闸门」调整为「原生为主，审批以后再说」。**

- 实测 `dsh-bili-scroll@2.0.2` 原生**没有事前审批机制**，只有三道闸 + 事后复核：
  1. 工具层硬闸：`commentOn = autoComment && mentionName && dmMode !== 'only'`（`bili_reply` 的 execute 内，`force: true` 可越闸）；
  2. MCP 白名单闸：`autoComment` / `replyToComments` 关闭时 `bili_reply` 不出现在工具列表；
  3. 章程提示词闸（`duty.md` 写死规则）；
  4. 事后复核：`lib/verify.mjs`，发后约 90s 查该评论是否真的公开可见。
- **决定**：本期**不自建**评论审批闸门；控制面就是插件设置页开关（`autoComment` / `mentionName` / `dmMode`）。
- **门禁默认值 = 默认审批**（用户 2026-11-28 明确）：默认**不允许自动公开评论** —— `autoComment=false`、`mentionName=""`、`dmMode='only'`，仅本人当场点名（`force`）才发。与「不随意评论」红线一致。
- 「免审批可切」在原生下**无对应物**；待将来自建审批系统时，按 **默认审批 + 可切免审批** 落地。
- 由此，本 ADR 决策第 3 条「自建评论审批闸门」及风险表「评论一律走我方审批闸门」两处，**推迟到后续 MVP**，本期不实现。

### 账号分工（2026-11-28 落地）

- **浏览 / 值班账号**：B 站 UID `1728219607`（第二个账号；凭证落在本机 `$DSH_HOME/bili-duty/bili_credential.json`，不进仓库）。
- **日报私信接收账号**：B 站 UID `387523009`（= 插件 `dmUid`；日报私信发给它）。
- **日报 QQ 推送**：QQ `2281612947`（**主人始终收**；`data/qq/config.json` 的 `biliPushEnabled` 是总开关，`biliPushTargets` 是「额外收件人」，留空就只推主人——2026-11-30 修正，此前是「填了就不推主人」）。旧 `DAFEIYU_BILI_PUSH_UID` 已移除。
- 用账号 A 浏览、推给账号 B，绕开 B 站「不能给自己发私信」（code 21026）。原账号凭证备份于 `bili_credential.387523009.bak.json`。
