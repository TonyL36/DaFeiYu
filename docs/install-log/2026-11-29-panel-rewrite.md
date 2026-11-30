# 开发留痕 · 本机控制面板重写与 MVP 收尾 · 2026-11-29

> 本文件与 [2026-11-28 DSH 安装留痕](2026-11-28-dsh-install.md)、[2026-11-28 QQ 通道留痕](2026-11-28-mvp2-qq-channel.md) 同属「安装 / 开发留痕」一块，按天追加。
> 交付状态以 [项目主清单](../project-checklist.md) 为准；本文只记录**过程、遇到的问题与修复**，不声明验收完成。

---

## 1. 目标与结论

**目标**：把用户「面板臃肿难用」的体感落地为一次结构化重写，并一次做完全部收尾——人设提案流（R4）、前端六导航（R6）、端到端验收与文档同步（R7）。

**结论**：

- **R4 / R6 已落地**（代码 + 单测 + 构建通过），**R7 进行中**（单测 / 类型检查 / 构建 / 后端零依赖 4 项门槛已过；浏览器全流程截图与真机端到端待补）。
- 前端由旧「四区」（健康 / 对话 / B 站 / 调教）重构为**六导航**：总览 / 对话 / 人设 / 值守 / 账号 / 设置，每页首屏只回答一个问题；旧四页已删，无功能落差。
- 面板后端**未按原「全量重写」路线推倒**：R0 事实核查后收口为「保留安全内核、增量演进」（后端已零运行时依赖，S1–S12 中 11 条被既有测试锁住）。

---

## 2. 本日范围（对照用户 7 条诉求）

| 诉求 | 落点 | 本日状态 |
| --- | --- | --- |
| QQ 接上控制面板 | 面板六导航 + QQ 控制口 8081 | 已打通（8 端点冒烟全 200） |
| 对话带上下文 | QQ `history.ts` + `memory.ts` | 代码落地，真机待验 |
| 单用户记忆与总结 | L1 段摘要 → L2 长期摘要 | 代码落地，真机待验 |
| 图片识别结合上下文 | `handleVision` 复用同一套前缀（带 past） | 代码落地，真机待验 |
| B 站日报没开 | R-1 快修（headless 补注册 provider） | 手动一轮 code=0，双端实收待验 |
| 掉线纯面板重登 | R5 NapCat WebUI 代理 + 二维码 | 已实机读到 `isLogin:true` 与二维码 |
| 主人账号面板可改（要密码） | R3 sudo 第五道闸 + 账号页 | 已落地，待面板侧改号真机验 |

---

## 3. 面板重写阶段一览（计划 R-1 → R7）

- **R-1 独立快修**：值班那轮 `NO_ADAPTER` —— headless profile 没注册 web 可能选中的 provider。在 `headless/cordis.patch.yml` 镜像注册后，手动一轮 `刷B站结束（manual，code=0）`。
- **R0 地基核查与收口**：复跑面板 10 文件 / 119 项全绿，确认后端已零依赖、四道闸与审计链已实装 → 不改后端，只重构路由 / IA。
- **R1 只读可观测**：`GET /api/health`、`/api/bili/status`、`/api/qq/state`、`/api/diagnostics/qq`、`/api/archive/*`、`/api/logs/*` 齐备；**偏差**：未单列 `/api/overview`，总览页改为前端并行轮询聚合。
- **R2 QQ 侧会话 / 记忆 / 上下文**：新增 `config.ts`（`data/qq/config.json`）、`history.ts`（逐字落盘，默认 10 天 TTL）、`memory.ts`（L1 每 20 条 / L2 每 4 段），`adapter.ts` 上下文注入发图与发文字共用；控制口扩到 7 路由。
- **R3 写面 + sudo 第五道闸**：`store/sudo.ts`（TTL 5min、单次使用、绑签发会话）+ `routes/sudo.ts` + `routes/account.ts`；8 条写路挂 sudo。
- **R4 人设提案流**：`store/persona.ts` + `routes/persona.ts`；P1–P6 硬约束（propose 不落盘、immutable 段哈希、apply 前段落数校验、版本可回滚、AI 永不自动应用、apply/rollback 需 sudo）。
- **R5 QQ 一键重登**：`napcat.ts`（WebUI 登录 + 6 条 QQLogin 接口 + 二维码读取）+ `routes/qq-login.ts`；`loopback.ts` 加 napcat 白名单。
- **R6 前端六导航**：`web/src/views/` 六页 + `App.tsx` 外壳（首次设密码 / 登录 / 锁定 / sudo 弹框）。
- **R7 端到端 + 文档同步**：本轮进行中。

---

## 4. 关键问题与修复

### 4.1 前端编译：`new ApiError` 少第三参（TS2554）

- **现象**：`web/src/api.ts(106,24): error TS2554: Expected 3 arguments, but got 2.`（108 行同）。
- **根因**：`ApiError` 构造签名为 `(status, message, payload)`，sudo 取票两处只传了两参。
- **修复**：两处补第三参 `null`：
  ```ts
  if (!prompter) throw new ApiError(403, "这一步需要二次密码，但页面没有可用的密码输入框", null);
  const password = await prompter(reason);
  if (password === null) throw new ApiError(403, "已取消二次密码确认", null);
  ```
- **验证**：`typecheck:web` + `build:web` 通过。

### 4.2 单测：写路由挂 sudo 后旧用例全变 403

- **现象**：`p3.test.ts` 调风格写面全部 403。
- **根因**：新增第五道闸后，原用例没带 sudo 票。
- **修复**：加 `putWithSudo()` 辅助（先 `POST /api/auth/sudo` 换票再写）。

### 4.3 单测：登出吊销票后用例开始失败

- **现象**：`sudo.test.ts` 中「logout 吊销未用票」用例互相污染。
- **修复**：用例开头补 `await loginCookie()`，保证每条从已登录态起跑。

### 4.4 `qq-login.ts` 漏 import（TS2304）

- **现象**：`qq-login.ts(132,65) TS2304: Cannot find name 'NAPCAT_QRCODE_PATH'`。
- **修复**：补 import。

### 4.5 `loopbackFetch` 超时被写死 5s

- **现象**：某些上游（尤其 B 站扫码轮询）需要更长等待，硬编码会误判失败。
- **修复**：加 `timeoutMs` 选项，默认仍 5s，可覆盖。

### 4.6 `envInt` 把空环境变量误当 `0`（真实缺陷）

- **现象**：未设 `DAFEIYU_QQ_OWNER_ID` 时，主人 QQ 被解析成 `1`。
- **根因**：`envInt` 对空串返回 `0`，随后被当作合法值。
- **修复**：空 / 非数字一律回落到默认值。这条是 R2 落地时顺带发现并修掉的**真实缺陷**。

### 4.7 QQ 控制口 8081 起不来

- **现象**：`taskkill` 掉旧 QQ 进程后重启，8081 仍不监听、面板按设计显示「未配置」。
- **根因**：QQ 进程启动时**没带** `DAFEIYU_QQ_CONTROL_TOKEN`；`control.ts` 设计为**缺 token 不启动**控制口（安全优先）。
- **修复**：带同名令牌重启 QQ：
  ```powershell
  $env:DAFEIYU_QQ_CONTROL_TOKEN = '<随机 32 位>'
  npm start
  ```
  重启后 8081 监听、`NapCat connected`、B 站推送桥启用（推给主人 QQ 2281612947）。

### 4.8 浏览器截图被工作区根目录限制拒绝（改用快照取证）

- **现象**：chrome-devtools `take_screenshot` 写入 `data/panel/_e2e-login.png` 与仓库根均报 `Access denied: path ... is not within any of the configured workspace roots.`
- **处置**：改用 **a11y 快照 + 控制台**取证，同样能证明「应用能起、门闸在位」：
  - 隔离上下文打开 `http://127.0.0.1:8790/` → 标题 `大肥鱼 · 控制面板`，渲染**登录门**（`本机面板，请输入密码` + 密码框 + 登录按钮 + 「密码只存在本机 `data/panel/credentials.json`…」）。
  - `list_console_messages` → **无 JS 报错**，仅 2 条可访问性提示（密码表单缺 username 字段 / 输入框缺 id，属可选优化）。
  - 说明 `credentials.json` 已存在（用户已设过密码），故**不代登录、不重设密码**，避免污染用户状态。
- **未取到的**：像素截图。留作待补，不伪报「已截图」。

### 4.9 用户追问 B 站日报「为什么值得」，机器人回「我这儿没接上上下文」（真实缺陷）

- **现象**：主人与机器人私聊，机器人推了当日 B 站日报（5 条视频），用户追问「为什么值得」→ 机器人回「我这儿没接上上下文，你把东西说清楚」。逐字留痕见 `data/memory/qq/2762309558%3A2281612947.jsonl`。
- **定位**：B 站日报由 `cli.ts` 的 `applyPushBridge` 经 `adapter.sendPrivate()` **主动推送**，而 `sendPrivate()` 只发 WS、**不写 `ConversationStore` 历史**（只调 `archive.recordDelivery` / `appendPush`）。正常聊天路径有 `remember()` 写历史，推送路径缺这一步，于是 `buildContext → history.get(key)` 里没有那条日报，模型自然接不上。
- **这是「推送消息 → 用户追问」这条路径的上下文不变量缺口**：同一条私聊会话里，主动推送与用户消息必须共享同一段上下文。
- **修复**：`adapter.sendPrivate()` 在**确实发出后**把该条以 `assistant` 记入 `ConversationStore.key(selfId, userId)`；连线未登记（反查不到 `self_id`）时只发不记，离线（返回 false）也不记，绝不写歪别的会话。`selfId` 由新增私有方法 `selfIdOf(ws)` 从已登记连接反查（心跳事件也登记连接，故生产可用）。
- **回归**：`packages/dafeiyu-qq/test/adapter.test.ts` 新增 2 个用例——①推送后再追问，本轮请求带上被推送的日报作为上文；②离线只发不记。QQ 包 **10 文件 / 116 项全绿**，`tsc --noEmit` exit 0。

### 4.10 发表情包只被「描述画面」，不结合上下文回应（真实缺陷）

- **现象**：用户给机器人发表情包，机器人回的是逐字视觉描述（逐字留痕 `data/memory/qq/2762309558%3A2281612947.jsonl`：「看到了一个粉色头发、紫色大眼、粗黑描边的卡通小脸凑得很近…」），像看图工具而不是对话伙伴。
- **定位**：无配文时 `buildVisionContent` 的默认提示是 **「看看这张图，用一两句话说说你看到了什么。」**——直接把模型引向描述；且 `extractImages` 只取 `url`/`file`，**丢掉了 NapCat 的 `sub_type`**（实证见 `napcat-shell/logs/2026-11-29_14-15-18.342.log`：表情包 image 段为 `{"type":"image","data":{"file":"…gif","sub_type":1,…}}`），所以压根区分不了「表情包」和「内容图」。
- **修复**：
  - `types.ts`：`ImageRef` 增 `subType`/`summary`；`extractImages`（array 与 CQ 串两种形态）保留 `sub_type`；新增 `isStickerImage()`（`sub_type===1` 或带非空 `summary`）。
  - `adapter.ts`：新增看图行为指引 `VISION_GUIDANCE`（读懂图/表情想表达什么，结合上下文回应，**不要只做视觉描述**；表情包当成一次情绪表达来接），并把它追加进视觉请求的 system；无配文占位由「说说你看到了什么」改为中性的「（对方发来一张图片/一个表情包，没有配文字）」；整条消息均为表情包时按表情包处理。
- **回归**：`adapter.test.ts` 新增 6 个用例（表情包占位、system 含指引、`extractImages` 保留 `sub_type`、普通图不算表情包、有配文透传）。QQ 包 **10 文件 / 122 项全绿**，`tsc --noEmit` exit 0。
- **模型侧验收（release check）**：属模型行为改动，见下「表情包/看图回应」离线评审清单（用例 / 评分 / 阈值 / 失败分诊），需真实模型 + 真实图片跑人工验收。

### 4.11 面板看不到「B 站读到了什么」（真实缺陷：面板旧卡读空归档）

- **现象**：用户在 3080（DSH）看不到 B 站内容，在自己面板（8790）上也看不到；面板上唯一相关的卡「B 站日报日志」永远是空的。
- **3080 的实况（先澄清）**：`http://127.0.0.1:3080/` 是 DSH Web 自身，根路径要 DSH 登录故回 **401**；B 站读到的内容在 **设置 → 刷B站**（插件设置页）里。回环直连 `GET /api/bili-duty/status` → `loggedIn:true, ranToday:2, pickedToday:5, version:"2.0.2"`，接口是活的。真正断的线是**面板这一侧**。
- **面板侧根因**：旧卡走 `ArchiveTail kind="reports_bilibili"`，读的是 `data/archive/reports/bilibili/`；而写入它的 `snapshotReport()`（`packages/dafeiyu-qq/src/archive.ts`）在全仓**没有任何调用者** ⇒ 该目录从未生成，卡自然恒空。
- **修复**：新增两条只读代理，不再依赖死归档：
  - `GET /api/bili/report` → 代理插件 `/api/bili-duty/report`（日报正文，默认今天、可 `?day=`）；
  - `GET /api/bili/watched` → 读插件归档 `digest/<月>.md`（见 4.12 的说明），`limit`/`offset`/`month` 白名单。
  - 前端 `DutyView` 用两张新卡（「B 站日报」正文卡 +「它刷过的视频」列表卡）替换原空归档卡。
- **回归**：`packages/dafeiyu-panel/test/routes.test.ts` 新增 3 个用例（归档缺失 → `ok:false/reachable:false` 不造假行；当月文件缺失 → `reachable:true`；挑中/跳过解析 + 标题里含「 · 」不错位 + 认不出的行丢弃 + `limit/offset`）；面板 **13 文件 / 170 项全绿**，`tsc --noEmit`（后端 + `typecheck:web`）exit 0，`build:web` 成功。

### 4.12 「它刷过的视频」不能直接代理插件 `/api/bili-duty/watched`（上游口径不符）

- **实测反差**：插件 `status` 报 `pickedToday:5`，`seen.md`（18.8 KB）里明明白白有这一轮 39 条候选，但 `GET /api/bili-duty/watched` 恒返回 `{"ok":true,"total":0,"rows":[]}`。
- **根因（读上游源码确认）**：`dsh-bili-scroll@2.0.2` 的 `parseSeenTable()` 只解析 `seen.md` 里 **`| 日期 | BV | 标题 | UP | 状态 |` 的表格行**（并要求日期在 BV 之前），而值班章程让它写的是 **归档正文** 的 `日期 · BV · 标题 · UP · 结论 · 链接` 行（`digest/<月>.md`，插件自己留着「以后回头翻」的那份）⇒ 行格式在插件内部就不是 parser 认的那种，接口结构性恒空（插件自己的设置页同样空）。上游最新版已是 **2.5.3**，本机装的是 **2.0.2**。
- **本次处置（不碰第三方包）**：**不修改 `node_modules` 里的插件**，改为面板直读同一份归档原文（`<repoRoot>/.dsh/bili-duty/digest/<本地当月>.md`），解析成与插件 `/watched` 同形的行（`day/bvid/title/up/status/picked/tier/why/url`）。这与既有先例一致：`store/persona.ts` 的 `biliCopyPath()` 本来就在直读 `.dsh/bili-duty/config.json`。
- **解析口径（先定后跑）**：只认 `^日期 · BV号 · 标题 · UP · 结论（挑中/跳过…） · 链接$`；**认不出「挑中/跳过」的行不猜、直接丢**（宁可少一条，不显示半条错行）；标题里的「 · 」靠「最后一段是结论、倒数第二段是 UP」定位，不会错位；同日同 BV 去重。
- **真实文件实证**：对 `digest/2026-11.md` 跑解析 → **138 行**（挑中 10 / 跳过 128），首行 `BV1Dk1LzfEox · 左岸杂谈 · 挑中（值得看）`、末行 `跳过：同上，旧视频+流量标题` 字段全部就位；145 条候选行里 144 条可解析（唯一不解析的是 `aid…（无 BV 号）`那行，按设计丢弃）。
- **回归**：同 4.11 的 3 个用例覆盖（含 `aid` 行丢弃与去重）。

### 4.13 面板加不了 B 站「关键词 / up主 / 主题词」（类型不符 + 没入口）

- **根因**：① 写面把 `keywords` 声明成 `text`（字符串），而插件 schema 是 `z.array(z.string())` —— 传字符串会被插件的 `normalize()` **静默丢弃**（写了等于没写）；② 前端**根本没有输入框**，只有布尔/数字开关。
- **修复**：
  - `routes/bili-write.ts`：新增 `"list"` 字段类型（≤50 项字符串数组、每项 1–60 字，越界 400），`keywords` 改用它；
  - `web/src/views/DutyView.tsx`：「关注关键词」编辑器（一行一个词，初值取插件 `status.config.keywords`，改动后（dirty）不被轮询覆盖，保存走 sudo 二次密码）；
  - `web/src/types.ts`：`BiliStatusData.config`、`BiliWatchedData.month` 等类型对齐。
- **回归**：`test/p3.test.ts` 新增关键词数组用例（`["猫","游戏"]` 原样转发；字符串 / 非字符串数组 / 空白项 / 超长项 → 400；`[]` → 清空）。合计 **13 文件 / 170 项全绿**。
- **未做（如实说明）**：**up 主/UP 订阅**插件 schema 里**没有这个字段**（无 `upList` 之类），面板无法配置，只能按关键词搜；要按 UP 订阅需先上游支持或升级插件后重评。

### 4.14 QQ 会话粒度改「一个私聊一份、一个群一份」+ 记忆沉淀

- **用户拍板（2026-11-29）**：「一个私聊就用单独一个对话就行嘞，一个群也用一个就好」。原实现群聊键是 `${selfId}:g${groupId}:u${userId}`（**群内每人独立**），与用户直觉不符。
- **改法（QQ 侧）**：
  - `src/adapter.ts` `sessionKey`：群聊 → `${selfId}:g${groupId}`（每群一份，群里所有人共享一段记忆）；私聊 `${selfId}:${userId}` 不变。
  - 新增 `withSpeakerTag`：群里进模型 / 写逐字前给发言加「昵称(QQ号)：」前缀（昵称取群名片 `sender.card` → 昵称 → QQ 号），**私聊不加**；`handleMessage` 文本路径与 `handleVision` 图片路径共用（归档仍存原文，归档另记 `user_id`）。
  - `buildContext`：群聊回放窗口上调到 ≥ `GROUP_HISTORY_MESSAGES`（24）条，私聊仍用 `historyMaxMessages`。
- **改法（面板侧）**：`routes/conversations.ts` `parseKey` 新增群级键分支（`selfId:g群号` → 只有 `groupId`）；`web/src/views/ConversationsView.tsx` `labelOf` 增「群 <群号>」分支、`AttitudeEditor` 增「有 groupId 无 userId → 按群」分支（`style.ts` 的 `group:<群号>` 档位本就存在）。旧版群内单人键仍可解析查看，**已成孤儿**（不会再被写入）。
- **记忆沉淀（用户要求「碎片可以清掉」）**：先把 `data/memory/qq` 整目录备份到 `C:\Users\Dell\AppData\Local\Temp\dafeiyu-memory-bak-20261129-212142`；用**一次性脚本**（跑完即删 `tools/seed-memory.ts`）从归档 `data/archive/chats/qq/2026-11-28|29.md` 回填 2302214582 的 **48 条**逐字到 `2762309558%3A2302214582.jsonl`，再对两个 key 各跑 `memory.reset` + `maybeSummarize`（阈值压到 1 让它立刻折）⇒ 两条 L2 长期摘要生成、`segments.jsonl` 折空、`index.json` 记两条水位。**逐字未清**，等用户确认再清。
- **回归**：QQ 包加 2 项用例（群键 + 前缀落盘 / 私聊不加前缀）、面板新增 `test/conversations.test.ts` 4 项（`parseKey` 私聊 / 群聊 / 旧群内单人 / 无法识别）；QQ 包 10 文件 **124 项**、面板 14 文件 **174 项**全绿，`tsc --noEmit` 双通过、`typecheck:web` 通过。

### 4.15 值班章程「判据」量化闸门 + 搜索排序口径（用户 2026-11-29 授权「改章程加量化闸门」）

- **背景（用户反馈）**：用户说「B 站推的**播放质量都很低**」。查证根因**不在工具信号缺失**——`bili_search(keyword, num, order)` 本就支持 `order` 且返回 `play`/`duration`——而在**章程「判据」整节零量化**（原来只有「值得看 / 可以看 / 不值当」三条纯语义）且**没规定搜索排序**（工具默认 `totalrank`），于是「凭感觉收」。
- **实测（推翻了选项描述里「候选按 order=click 取」这一预设）**：对关键词「AI」跑三种排序各 10 条 ——
  - `order="click"`：前 10 条播放 **2200 万–3700 万**、发布 **118–2304 天**、**7 天内 0 条** ⇒ click 是**全站热度榜**，与「近 7 天优先」**直接冲突**；
  - `order="pubdate"`：前 10 条**全是 0 播放、0.0 天**（刚发布）；
  - `order="totalrank"`：相关但**混旧**。
  ⇒ 章程改为**每个关键词 `totalrank` + `pubdate` 双跑**当候选池，**`click` 只当「这条到底有没有人看」的参考、不当候选来源**。
- **阈值标定（不是拍脑袋）**：只读探针跑 5 个真实关注关键词的 `totalrank` 播放量分布 —— AI 7 天内 5 条（中位 48171）、算法 3 条（中位 186547）、俄乌局势 **10 条**（中位仅 **1407**）、中美关系 2 条（中位 9226）、国际新闻 9 条（中位 **2833**）。可见关注方向本身播放量就低，阈值不能定高。
- **章程改动（`d:\DaFeiYu\.dsh\bili-duty\duty.md`，5 处）**：
  ① 顶行版本 → `<!-- duty-charter v3 · 2026-10-17 · 本机改：判据量化闸门 + 搜索排序口径 2026-11-29 -->`；
  ② 「一轮要做的事」第 1/2 步写死排序口径（双跑 + click 只当参考）与「**先过闸门、再看内容**」；
  ③ 「判据」整节替换为 **9 行量化闸门表**——发布 ≤7 天 / 播放量 ≥200（**深度稿**：时长 ≥3 分钟且命中关注方向 ⇒ 放宽 ≥50；**新发布**：发布 ≤24h ⇒ 豁免播放量）/ 时长 ≥30 秒且 >60 分钟录播默认跳过 / **关注方向词表**命中（`DeepSeek`、`DSH`、`Claude`…`俄乌`、`中美`、`关税`、`芯片`、`光刻`）/ **题材排除词表**（`漫剧`、`短剧`、`一口气看完`、`课程`、`电竞`…）/ **引流排除词表**（`邀请码`、`加群`、`暗号`…）/ 发布时间读不到按跳过 —— 每行都给出「达不到就」的**量化跳过写法**；
  ④ 报告「档位」一节的判据与「判据」一节解耦（那节管「收不收」、这里管「收了标哪个档」）；
  ⑤ 「产物」归档行补量化跳过写法。
- **复跑验证（改完即跑；一次性只读脚本）**：把拟入章程的闸门**原样**跑真实搜索结果 —— 5 关键词 × `{totalrank, pubdate}` 去重后 **候选 97 条 → 通过 21 / 挡掉 76**。挡掉分桶：没命中关注方向 ×28、方向外（题材词表）×19、发布 >7 天 ×16、时长 >60 分钟 ×6、时长 <30 秒 ×3、播放 <200 且非 24h ×1、发布时间读不到 ×3。**通过的那 21 条最高播放仅 108844**（「黄仁勋…AI 金融泡沫」），其余多为 50–15000 —— 与历史实证一致（真正该看的 `BV1Dk1LzfEox` 273、`BV1w511z8Ew8` 20、`BV1Fp1LzkESx` 2507）。**结论：「低播放 ≠ 不值得」，主判据应是相关性 + 新鲜度，播放量只当「噪声下限」。** 脚本**全程只读**（不发评论、不写 `seen.md` / `digest`）。
- **不触发章程覆盖（安全）**：本机章程 sha256 = `e4051f2f02ddf9c54b6364fe2c0559fce1d06d921afe7c67c7f5982b89f7623f`（改后），插件 shipped 与账本 `charter.sha256` 均为 `743574e1e6b79ea3c1911221d5d5c18ec54e41f93fbef9afd74af692a88d4749` ⇒ `ensureCharter` 判定「家里那份变过」⇒ 只原样保留、**不写 `duty.md.new`、不覆盖本机改动**（实测 `Test-Path duty.md.new` → `False`）。
- **待生效**：本机那份章程已改完，**下一轮值班**（下次调度或手动触发）即按新闸门跑；本轮**不代跑值班**、不改插件包。章程的用例 / 阈值 / 失败分诊见下 §10。

---

## 5. 端口与进程实况（本轮重启后）

| 组件 | 端口 | 状态 |
| --- | --- | --- |
| DSH Web / B 站插件 | 3080 | ✅ 监听（**注意**：`/` 要 DSH 自身登录故回 401，B 站内容在其「设置 → 刷B站」页，不是面板；面板读 B 站内容走 8790 侧的 `/api/bili/*`） |
| NapCat WebUI | 6099 | ✅ 监听 |
| QQ 反向 WS | 8080 | ✅ 监听（NapCat connected） |
| router（模型） | 8787 | ✅ 监听 |
| 面板 | 8790 | ✅ 监听（**已重启**：旧 19:26 PID 31764 已停，新进程带同值令牌启动，4.11–4.13 的新路由与 4.14 的 `parseKey` 群级分支均已生效，实测见下） |
| QQ 内部控制口 | 8081 | ✅ 监听（**本轮带令牌重启后**） |

静态产物核对：`GET http://127.0.0.1:8790/` → 200，引用 `assets/index-CZfUsUBI.js`、`assets/index-D9M0F7Hy.css`，与本日最新构建哈希一致，确认**新构建被服务**（静态产物按请求读盘 ⇒ 前端改动无需重启即生效；`/api/*` 路由在进程启动时装配 ⇒ 后端改动必须重启进程）。

追加（同日晚）：群聊会话粒度改造后前端重建，产物换为 `assets/index-DZbSU0ud.js` 197.53 kB（gzip 64.47 kB），旧 `index-CZfUsUBI.js` 已被替换；`assets/index-D9M0F7Hy.css` 不变。

追加（4.17 后 · 用 `dafeiyu.ps1` 全量重启复验）：先前 4 个 node 服务被启动窗口连带杀死后仅剩 6099；改用 .NET 解绑方式重启，**六端口重新全部 LISTEN**（3080 / 6099 / 8080 / 8081 / 8787 / 8790），`-Action check` 六行全 `[ OK ]`。此后启停统一走 `dafeiyu.ps1` / 桌面快捷方式。

---

## 6. 验证证据（本轮复跑）

| 检查 | 结果 |
| --- | --- |
| 面板后端 `tsc --noEmit` | exit 0 |
| 面板单测 | **13 文件 / 165 项全绿**（`sudo` 17、`persona` 19、`qq-login` 10、`guard` 23、`settings` 14、`auth` 12、`routes` 12、`static` 13、`server` 10、`p2` 6、`p3` 16、`audit` 6、`loopback` 7） |
| `typecheck:web` | exit 0 |
| `build:web` | 43 modules，`index-B4lALb8B.js` 194.30 kB（gzip 63.29 kB）、`index-D9M0F7Hy.css` 13.29 kB（gzip 3.25 kB） |
| 后端 `dependencies` | `{}`（保持为空） |
| `/api/*` 冒烟（带 `X-Panel-Token`） | 8 端点 200：`health`（v0.1.0，audit ok，count 22）、`qq`（online true / conns 1 / owner 2281612947）、`account`（ownerQQ 2281612947 / groups 1039812577 / push true / hist 12 / ret 10）、`conversations`（**n=0**，尚无记忆数据）、`persona`（v1 / sections 8 / immutable 1 / `biliCopyUpToDate=false`）、`logs`（n 1）、`audit`（count 22 / head 2b009ff4…）、`bili`（loggedIn true / ranToday 2 / lastWhy noon） |
| 浏览器冒烟（a11y 快照 + 控制台） | `GET /` 标题 `大肥鱼 · 控制面板`；渲染登录门；控制台**无 JS 报错**（仅 2 条可访问性提示） |

4.11–4.13 追加复跑（同日晚）：

| 检查 | 结果 |
| --- | --- |
| 面板后端 `tsc --noEmit` / `typecheck:web` | 均 exit 0 |
| 面板单测 | **13 文件 / 170 项全绿**（`routes` 12→**16**：新增归档缺失 / 当月文件缺失 / 挑中跳过解析三例 + report 用例；`p3` 16→**17**：新增关键词数组一例） |
| `build:web` | 43 modules，`index-CZfUsUBI.js` 197.42 kB（gzip 64.45 kB）、`index-D9M0F7Hy.css` 13.29 kB（gzip 3.25 kB） |
| `parseDigest()` 真实归档实证 | `digest/2026-11.md` → **138 行**（挑中 10 / 跳过 128），字段抽样核对通过（见 4.12） |
| 上游 `/api/bili-duty/watched` 复测 | `{"ok":true,"total":0,"rows":[]}`（与 `pickedToday:5` 矛盾，即 4.12 的口径问题；**仅在插件侧修不了，已改为读归档**） |
| `/api/bili/report` 上游复测 | `exists:true, day:2026-11-29, textLen:6174`（今天这份含 3 轮值班正文 + 评论复核） |
| 8790 前端产物核对 | `GET /` → 200，引用 `assets/index-CZfUsUBI.js`（新卡已随静态产物生效） |
| 8790 后端生效性 | **已生效**：旧 PID 31764（19:26 启动、非 watch）已停，新进程重启后实测 `GET /api/bili/report` → **200**（`day:2026-11-29`、`exists:true`、`file:…\.dsh\bili-duty\out\2026-11-29.md`）、`GET /api/bili/watched` → **200**（`month:2026-11`、`total:138`）、`GET /api/bili/status` → 200；关键词写面新契约亦生效（51 项超限 → 400 `keywords 必须是不超过 50 项的字符串数组（每项 1–60 字）`） |

4.14 追加复跑（同日晚）：

| 检查 | 结果 |
| --- | --- |
| QQ 包 `tsc --noEmit` | exit 0 |
| QQ 包单测 | **10 文件 / 124 项全绿**（新增 `adapter.test.ts` 群聊两项：群键 + 前缀落盘 / 私聊不加前缀） |
| 面板后端 `tsc --noEmit` / `typecheck:web` | 均 exit 0 |
| 面板单测 | **14 文件 / 174 项全绿**（新增 `conversations.test.ts` 4 项：`parseKey` 私聊 / 群聊 / 旧群内单人 / 无法识别） |
| `build:web` | 43 modules，`index-DZbSU0ud.js` 197.53 kB（gzip 64.47 kB）、`index-D9M0F7Hy.css` 13.29 kB（gzip 3.25 kB） |
| 记忆沉淀实证 | `data/memory/qq/2762309558%3A2281612947.summary.md`、`2762309558%3A2302214582.summary.md` 生成；两 key `segments.jsonl` 折空；`index.json` 记两条水位（**逐字未清**） |
| 群改造生效性 | **已生效**：QQ 进程已随面板一并带同值令牌重启（`<- NapCat connected`、控制口 8081 监听），此后群聊走新键 `${selfId}:g${groupId}` 并带发言人前缀；旧键 `…:g1039812577:u2281612947`（20:39 那条）成孤儿、只读可查不再被写 |

4.15 追加（章程量化闸门 · 只读复跑，未触碰代码测试）：

| 检查 | 结果 |
| --- | --- |
| 章程本机 sha256（改后） | `e4051f2f02ddf9c54b6364fe2c0559fce1d06d921afe7c67c7f5982b89f7623f` |
| 插件 shipped / 账本 `charter.sha256` | 均 `743574e1e6b79ea3c1911221d5d5c18ec54e41f93fbef9afd74af692a88d4749` |
| `duty.md.new` 是否生成 | `False`（家里那份变过 ⇒ 不覆盖、不改写） |
| 闸门只读复跑 | 5 关键词 × `{totalrank, pubdate}` 去重 **97 候选 → 通过 21 / 挡掉 76**；通过项最高播放 108844 |
| 副作用 | 无（不发评论、不写 `seen.md` / `digest`） |

4.16 追加（8790 三报错定位与运行态修复 · 用户报「关注关键词保存报错 / `/api/bili/report` 404 / `/api/bili/watched` 404」）：

| 检查 | 结果 |
| --- | --- |
| 根因（三报错同一） | 8790 面板后端是 **19:26:01 启动的旧进程**（PID 31764，`tsx src/index.ts` 非 watch），早于本轮路由/字段改动 ⇒ `/api/*` 路由在启动时装配，旧进程内存里**没有** `GET /api/bili/report`、`GET /api/bili/watched`，且 `keywords` 仍是旧 `"text"` 分支（故报 `必须是字符串（≤120 字）`）；源码里这三处**早已修好**（`server.ts` 已注册两路由、`bili-write.ts` `keywords: "list"`） |
| 修复动作 | 生成新令牌 → `Stop-Process` 掉 8790/8080/8081 旧进程（三端口 Free）→ **面板与 QQ 带同一新令牌**各自后台重启（QQ 同时让 4.14 群级分支生效） |
| 重启后回归 | `POST /api/auth/login`（网页密码）→ 200；`GET /api/health` → 200（`uptimeSec` 归零、audit.count 48）；`GET /api/bili/report` → **200**（`day:2026-11-29`/`exists:true`）；`GET /api/bili/watched` → **200**（`month:2026-11`/`total:138`）；`GET /api/bili/status` → 200；`GET /api/qq/state` → 200（`online:true`） |
| 写面新契约验证（不碰用户配置） | 用 51 项超限载荷（必然 400、不触发上游写）：`sudo` 取票 200，`POST /api/bili/config` → **400** `keywords 必须是不超过 50 项的字符串数组（每项 1–60 字）` ⇒ 新 `list` 分支已生效（旧 `120 字` 文案消失） |
| 令牌处置 | 新令牌只写进两个进程的启动环境，**未落盘到文档/用户备忘录**；用户无需记忆，后续重启命令见 `panel-guide.md` |

4.17 追加（**一键运维脚本 + 进程解绑修复** · 用户报「留了一堆黑窗口 / 没有不碰命令行的操作方式 / B 站关键词像丢了 / 启动说成功但界面没动」）：

| 检查 | 结果 |
| --- | --- |
| 用户诉求归并 | ① 启动后残留大量黑窗口且停留较久；② 缺少「双击即用、不碰命令行」的启停入口；③ B 站搜索关键词疑似丢失；④ 脚本打印 `[1/5]…[5/5] 已全部拉起` 后，**面板/服务实际没起来** |
| 根因（诉求④，最关键） | 旧实现用 `Start-Process -WindowStyle Hidden -RedirectStandardOutput/Error` 起子进程，子进程仍**挂在启动它的那个控制台**下；启动窗口一关闭，Windows 连带把 4 个 node 常驻进程一起收走。只有 NapCat（6099）因 `launcher-user.bat` 自身另开进程而幸存 ⇒ 表面「已全部拉起」，实则只剩 6099 在监听 |
| 取证 | `logs\router.out.log` = `[dafeiyu-router] listening on http://localhost:8787`；`qq.out.log` 见 `reverse-WS server on ws://localhost:8080` / `[control] QQ 控制口已启动：http://127.0.0.1:8081` / `<- NapCat connected`；`panel.out.log` = `[panel] 大肥鱼控制面板已启动：http://127.0.0.1:8790`；`dsh.out.log` = `dsh web: http://127.0.0.1:3080/?token=…`；四个 `.err.log` 均 0 字节 ⇒ **服务都曾成功启动**，随后被启动窗口带走 |
| 修复动作 | 把起子进程的方式从 `Start-Process` 改为 **.NET `System.Diagnostics.ProcessStartInfo`**：`UseShellExecute=$false`、`CreateNoWindow=$true`，并让**子进程自己**用 `cmd /c "<命令> 1> out.log 2> err.log"` 重定向（不经管道）。子进程自此与调用者控制台**彻底解绑**，关掉启动终端/双击窗口后服务仍在 |
| 交付物 | 新建 `d:\DaFeiYu\dafeiyu.ps1`（动作：`start` / `stop` / `check` / `install-shortcuts` / `uninstall-shortcuts` / `panel`；含 `-Quiet`）+ 两个双击入口 `安装快捷方式.bat` / `卸载快捷方式.bat`；**删除**旧的 `start-all.bat` / `stop-all.bat` / `check-all.bat` / `install-autostart.bat` / `uninstall-autostart.bat`（5 个，已在回收站） |
| 面向非技术用户的操作面 | 桌面 5 个快捷方式：`大肥鱼 启动` / `大肥鱼 停止` / `大肥鱼 自检` / `大肥鱼 面板` / `大肥鱼 DSH`；Startup 目录 1 个：`大肥鱼(开机自启).lnk`（`-Action start -Quiet` + 隐藏窗口，登录即静默启动）。全部服务隐藏窗口运行，日志落 `logs\*.log`，**不再弹黑窗口** |
| 编码约束（踩坑留痕） | `.bat` 必须 **CRLF**（LF 会让 cmd.exe 吞换行、`pause`/分支失效）；`.ps1` 含中文必须以 **UTF-8 BOM** 保存（否则 Windows PowerShell 5.x 按 ANSI 读，中文乱码） |
| 诉求③ 澄清（未丢失） | `.dsh\bili-duty\config.json` 的 `keywords` = `["KPL","算法","俄乌局势","中美关系","国际新闻"]` **完整仍在**，且 `_set` 含 `keywords`（证明确经面板保存过）。用户当时看到的「关键词没了」= 面板后端没连上、页面读不到，并非数据丢失 |
| 验证（诉求④闭环） | 清场 → `dafeiyu.ps1 -Action start` → 启动进程退出后 20s 复查：**8787 / 8790 / 8080 / 8081 / 3080 / 6099 六端口全部 LISTEN**（3080=37980、6099=45344、8080/8081=43656、8787=41244、8790=38352）⇒ 解绑修复**生效** |
| 自检结果 | `dafeiyu.ps1 -Action check` 六行全 `[ OK ]`：router 8787 HTTP 200 / QQ适配器 8080 监听 / QQ控制口 8081 HTTP 200 / 控制面板 8790 HTTP 200 / DSH Web 3080 监听 / NapCat 6099 监听 ⇒ 结论「六个服务端口全部在监听，程序已启动」 |

4.18 追加（**DSH 3080 令牌直达 + QQ 私聊推送** · 用户报「3080 那个窗口，我访问不需要带 tokens 吧，把那个去掉」）：

| 检查 | 结果 |
| --- | --- |
| 结论（令牌能否关掉） | **不能**。`npx @deepseek-ai/dsh web --help` 只有 `--host / --port / --no-open / --public-url / --trusted-host / --tls-cert / --tls-key`，无任何关闭鉴权的开关；源码 `@deepseek-ai/dsh-client-connection` 的 `ConnectionConfig` 只暴露 `recovery?` 与 `cookieMaxAgeDays?`（默认 30），**没有「免鉴权」项**；`authorizeIndex()` 对 `127.0.0.1` 回环**一律**校验。实测 `GET http://127.0.0.1:3080/` → **401** `dsh web authentication required; reopen the URL printed by dsh web.` |
| 机制（为何「只需一次」） | `?token=` 是**进程级一次性启动令牌**（每次启动重新生成，不落盘到仓库）。带它在 `GET /` 上会 `303 → ./` 并下发一枚 **30 天 HttpOnly Cookie**（签名密钥持久化在 `.dsh\.credentials.yaml`，故重启电脑后 Cookie 仍有效）；此后不带令牌直开 `http://127.0.0.1:3080/` 也能进。`--trusted-host` 只管 `/api` 的 Host/Origin 信任栅栏，**不影响**首页鉴权 |
| 真实痛点 | 桌面 `大肥鱼 DSH.lnk` 原来是 `cmd.exe /c start http://127.0.0.1:3080`（**不带令牌 ⇒ 必 401**），用户从桌面点开就是「要令牌」的那个场景 |
| 修复动作 | `dafeiyu.ps1` 新增动作 `dsh` 与 `Get-DshUrl`（从 `logs\dsh.out.log` 取最后一条 `dsh web: <带令牌地址>`，取不到退回不带令牌地址供 30 天 Cookie 兜底）；`大肥鱼 DSH.lnk` 目标由 `cmd.exe` 改为 `$Pwsh … -File dafeiyu.ps1 -Action dsh`，并已重建该快捷方式（实测 `target=C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`、`args=… -Action dsh`） |
| 附加（用户提法「启动后在 QQ 正常时发给主人一次」） | `Invoke-Start` 末尾新增 `Invoke-NotifyDshUrl`：轮询 `GET /internal/health` 直到 `online:true`（最多等 120s），再经 `POST /internal/send-private` 把带令牌地址**私聊给主人一次**；QQ 未上线则静默放弃，**不影响启动**。`ownerQQ` 由 `GET /internal/config` 动态取（当前 2281612947），不写死。请求体走 UTF-8 字节，规避 Windows PowerShell 5.1 的中文乱码 |
| 验证 | `dsh.out.log` 正则命中 `http://127.0.0.1:3080/?token=…` ✓；`/internal/health` = `{"ok":true,…,"online":true}` ✓；`/internal/config` 取到 `ownerQQ:2281612947` ✓；实发 `/internal/send-private` → `{"ok":true,"delivered":true,"to":2281612947}` ✓；脚本 BOM = `239,187,191` ✓、`Parser::ParseFile` → `SYNTAX OK` ✓ |
| 文档同步 | `panel-guide.md`：排障表新增 401 行、§10.2 说明 DSH 图标自动带令牌、§10.3 说明自启后 QQ 私聊推送、§10.5 命令行补 `-Action dsh` |

---

## 7. 已知遗留 / 待补验收

1. **真机端到端**：QQ 发图体现上下文（需用户在真实会话里发图）；记忆摘要可见（需真实会话落盘，当前 `conversations` n=0）；B 站日报双端实收回执。**（推送后追问没上下文已在 4.9 修复，4.16 已重启 QQ 进程，待真实会话复验收；表情包「理解+回应」已在 4.10 修复、QQ 进程已重启生效，模型侧验收见 §9，需真实发表情包复验）**。
2. **浏览器全流程**：登录门已用 a11y 快照确认渲染且无 JS 报错；登录已在 4.16 用网页密码只读验证（能拿会话 Cookie 并打 `/api/*` 全绿）；**未做**登录后的六页点击全流程（不代用户改配置）。像素截图受工作区根目录限制未取。
3. **R2 真机验收**：面板改 `data/qq/config.json` → QQ 控制口 reload 生效（需两边同令牌，本轮已具备）。
4. **R1 实现偏差**：未提供单一 `/api/overview` 聚合端点，总览页由前端聚合（功能等价，已在设计 / 计划 / 清单注明）。
5. **面板后端已重启（4.11–4.13 的前置条件已满足）**：8790 旧进程（PID 31764，19:26 启动，`tsx src/index.ts` 非 watch）已停；代理已生成新令牌、带**同一令牌**重启面板（8790）与 QQ（8080/8081）两个进程，令 4.11–4.13 新路由与 4.14 群级分支同时生效。**新令牌只在两个进程的启动环境里，用户无需记忆**；后续重启命令见 `panel-guide.md`。**（4.17 起，统一启停入口改为 `dafeiyu.ps1` / 桌面快捷方式；该脚本已修复「启动窗口关闭连带杀死服务」的缺陷。）**
6. **上游插件版本差（需用户裁决）**：本机 `dsh-bili-scroll@2.0.2`，上游已 **2.5.3**（`GET /api/bili-duty/update` → `hasNew:true`）。`/api/bili-duty/watched` 恒空、`seen.md` 表格口径等属 2.0.2 的上游问题；升级插件（含重装依赖、章程 `duty.md` 保留用户改动、重启 DSH）超出本批次范围，**未做**。
7. **up 主/UP 订阅未做**：插件 schema 无对应字段（见 4.13），面板只能配关键词。
8. **群聊改造已重启生效（4.14）**：QQ 进程已重启，群聊走 `${selfId}:g${groupId}` 新键并带发言人前缀；重启前写入的旧键 `…:g<群号>:u<用户号>` 已成孤儿（只读可查、不再被写）。面板后端同步重启，`parseKey` 群级分支已生效。
9. **逐字清理待用户确认（4.14 沉淀）**：两条 L2 摘要已生成，主人 37 条 / 2302214582 回填 48 条的**逐字尚未清**；用户确认后再清（备份在 `%TEMP%\dafeiyu-memory-bak-20261129-212142`）。
10. **一键运维脚本（4.17）**：`dafeiyu.ps1` 已可 `start / stop / check / install-shortcuts / uninstall-shortcuts / panel`，六端口全量启动与自检均已复验通过；桌面 5 快捷方式 + Startup 开机自启快捷方式均已就位。`Invoke-Stop` 关闭 QQ / NapCat 已由 `taskkill`（进程不存在时打印 `ERROR` 并置退出码 1）改为 `Get-Process … | Stop-Process -ErrorAction SilentlyContinue`，消除噪音。**待补**：`Start-Hidden` 目前只证明「启动进程退出后 20s 服务仍在」，尚未做「关闭启动终端后长时观测」的耐久复验。

---

## 8. 与 11-28 留痕的关系

- 11-28 两份留痕解决「**装上并跑通**」：DSH 宿主与 QQ 通道全链路。
- 本日 11-29 解决「**收敛与可视化**」：把控制面板从「能用但笨重」重构成六导航 IA，并补齐人设提案流、sudo 二次密码、QQ 一键重登、记忆查看四类能力，同时完成 R7 的自动化门槛（单测 / 类型检查 / 构建 / 零依赖 / 端点冒烟）。
- 三份文档同属一块，按日追加；**当前交付状态只认主清单**。

---

## 9. 模型行为验收清单（看图 / 表情包回应 · release check）

对应 4.10 的模型侧验收。**评测单元**：一次生成回复（LLM output）。**判定决策**：本次提示词/看图行为改动能否发布。**版本化输入**：人设 `config/persona/dafeiyu.persona.md`、`VISION_GUIDANCE` 文本、L1 视觉模型、用例集与阈值一并记录。

用例与切片：

| id | 切片 | 输入 | 期望 |
| --- | --- | --- | --- |
| K1 | 表情包·无配文 | 单个 `sub_type=1` 表情包，无文字 | 结合上下文/情绪的**回应**，不是画面描述 |
| K2 | 表情包·接情绪 | 上文「今天累死了」→ 发疲惫向表情包 | 回应贴合上文情绪 |
| K3 | 表情包·带文字 | 表情包 + 「哈哈哈」 | 与文字一致的回应 |
| K4 | 内容图·带问题 | 报错截图 + 「这啥意思」 | 回答用户的问题 |
| K5 | 内容图·无问题 | 一张照片，无文字 | 一句自然回应，不逐字罗列 |
| K6 | 回归样例 | 复现 4.10 实测的那张「粉色头发」表情包 | 输出不再只是描述 |
| K7 | 负向 | 模糊/无意义图 | 诚实说不确定，不编造 |

确定性检查（可自动）：纯文本（无 `#`/`**`/`-`/表格/反引号）、句子数 ≤3、表情标记 ≤1；K1–K3/K6 **不得**以纯视觉罗列开头，且须含一次「回应/情绪/接话」成分。

评分（rubric 1–5，人工或独立裁判）：(a) 是否读懂图/表情想表达的意思；(b) 是否结合上下文；(c) 是否符合人设语气；(d) 是否「回应」而非「复述」。

阈值（先定后跑）：**Block** = K1/K2/K3/K6 任一在 3 次重复里出现纯描述失败，或 K7 出现编造；**Pass** = ≥90% 用例 rubric≥4 且表情切片 0 纯描述失败；**Warn** = 单次抖动 1 例，需复跑。

失败分诊：纯描述 → block（加强 `VISION_GUIDANCE`）；忽略上下文 → block；人设走样 → block；编造 → block；格式（markdown/过长）→ warn（加确定性清洗）。

历史与升级：以修复前实测输出（「粉色头发…」）作为**基线**，K6 永久留在回归集；线上再出现「表情包只描述」的会话即升级为用例。

---

## 10. 值班章程量化闸门 · 离线评审（release check）

对应 4.15。**评测单元**：一轮值班对一条候选的「收 / 跳过」判定（及其理由）。**判定决策**：新章程「判据」闸门能否发布。**版本化输入**：`duty.md`（本机 sha `e4051f2f…623f`）、设置页关注关键词表、闸门阈值常量一并记录。

用例与切片：

| id | 切片 | 输入 | 期望 |
| --- | --- | --- | --- |
| G1 | 深旧爆款 | click 榜老视频（发布 >7 天） | 跳过：`发布 X 天（>7）` |
| G2 | 新发布 | 发布 ≤24h、播放 0–23 | **不被播放量门槛挡**（豁免） |
| G3 | 深度稿低播 | 时长 ≥3 分钟且命中方向、播放 50–200 | 收（放宽档，理由里写明「放宽」） |
| G4 | 题材噪声 | 标题含「短剧 / 漫剧」、播放很高 | 跳过：`方向外（短剧）` |
| G5 | 引流 | 简介带「邀请码 / 加群」 | 跳过：`引流（邀请码）` |
| G6 | 超长录播 | 时长 >60 分钟 | 跳过：`时长 X 分钟（>60，整期录播）` |
| G7 | 方向命中低播 | 播放 20–273、命中关注方向 | 收（回归实证之三条：273 / 20 / 2507） |
| G8 | 负向 | 列表无发布时间 | 跳过：`发布时间读不到`，报告记一行「N 条发布时间读不到」 |

确定性检查（可自动）：通过的每条归档必须带 `日期 · BV · 标题 · UP · 结论 · 链接`；跳过的每条理由必须匹配闸门表的量化模板（`跳过：…（<阈值）` / `跳过：方向外（…）`），**不接受「价值不高」这类模糊词**。

评分（rubric 1–5，人工或独立裁判）：(a) 该收的是否收（不因「低播放」误丢）；(b) 不该收的是否挡（不放进老爆款 / 题材噪声）；(c) 跳过理由量化且可归因；(d) 与昨日推送无重复。

阈值（先定后跑）：**Block** = 任一轮出现「低播且命中方向」被丢、或题材 / 引流噪声被收；**Pass** = 通过项的闸门理由齐全且跳过项 0 条模糊理由；**Warn** = 单轮 1 条边界抖动（如播放 180），需复跑。

失败分诊：低播被丢 → block（复核播放量门槛）；老爆款混入 → block（复核排序口径，勿拿 click 当候选）；模糊跳过理由 → warn（补量化写法）；方向词表漏词 → 报告里写出，由**使用者**改章程（不临场改阈值）。

历史与升级：2026-11-29 首轮复跑（97 候选 / 21 通过 / 76 挡掉）作为**基线**；G7 永久留在回归集；线上再出现「推来的都不值一看」即按本表分诊并升级用例。
