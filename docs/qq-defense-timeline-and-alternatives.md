# QQ 反第三方防护时间线与备选路线（2026-12-05 整理）

> 背景：本机 2026-12-05 重启后 NapCat 注入启动必崩（`0x80000003` / `__fastfail`，`QQNT.dll+0x26b6e3a`，函数引用 `'no-sandbox'`）。NapCat 4.18.42 与源码重建的 4.18.33 均复现，QQ 本体单独启动正常。本文把「防护从哪个版本开始、哪些工具还有应对、我们还能走哪条路」整理成档，供决策。
>
> 现场证据与回滚点见 [交接文档](handover-2026-12-05-qq-injection-failure.md)。

> ⚠️ **2026-12-05 22:31 更正**：本机这次故障的**真正根因**是 D:\DaFeiYu 被打了 **Low Mandatory Level（低完整性）** 标签——NapCat 注入 DLL 从低完整性路径加载时被 QQ 自检 __fastfail 拒绝；把目录完整性调回 Medium 后，NapCat **4.18.42 配 QQ 9.9.35-52892 直接工作**。因此本文的版本时间线**不是**本次故障的结论，只作为以后「要不要迁 QQ 版本 / 换框架」的社区资料参考（9.9.37 五道防线、SnowCat V8 通道等仍然有效）。详见 [交接文档](handover-2026-12-05-qq-injection-failure.md)。
## 1. 一句话结论

- **9.9.33 起就有针对第三方注入的校验**（NapCat 4.18.42 配 9.9.33 直接 `v2:-8`；本机是 `__fastfail` 自杀），**9.9.35 是 NapCat 路线的最后稳定线**（SnowCat 团队 2026-11-11 的现役机就是 `9.9.35-52892` + NapCat 4.18.28），**9.9.37 是「五道防线」的封堵版**（上游 NapCat 在 9.9.37 上完全失效，2026-11-10 停更、11-12 清空仓库）。
- 9.9.37 之后仍有一条公开可用的注入通道：**SnowCat 的 V8 编译器通道**（winmm 侧加载 + MinHook `v8::ScriptCompiler::Compile*`），全开源、MIT。
- 不想碰注入就只剩两条：**QQ 官方机器人**（审核制，AppID/AppSecret）或**换掉 QQ 这个通道**（微信个人号已经跑通）。

## 2. 版本时间线（按社区实测证据）

| QQ 版本 | 状态 | 证据 / 说明 |
| --- | --- | --- |
| 9.9.22-40990 | NapCat 的 `qqnt.json` 钉死版本 | NapCat Hook DLL 按它做版本描述；SnowCat 审计确认消费者是 `NapCatWinBootHook.dll` |
| 9.9.30-44498 | OneKey 一键包出厂版本 | SnowCat 审计：便携 QQ 初始 build |
| **9.9.33-52230** | **NapCat 可配 4.18.33；4.18.42 起不稳** | 公开实测表：`9.9.33 + 4.18.33 = ✅`；`9.9.33 + 4.18.42 = ❌ worker fork v2:-8`；本机为 `__fastfail` |
| **9.9.35-52892** | **NapCat 路线最后稳定线** | SnowCat 审计（2026-11-11）：现役便携 QQ 由 44498 原地升到 52892，NapCat 4.18.28 稳定运行 |
| **9.9.37-54395** | **五道防线，NapCat 全线失效** | 官方 2026-11-03 构建；SnowCat《从 P1 到 V8》逐条实测；上游 NapCat 同日报「Ending」 |
| 9.9.38-55173 | 本机曾下载的热更新 | 已在本机停用并挪到 `tmp\qq-update-parked-2\`；没有公开的 NapCat 兼容记录 |

**9.9.37 的五道防线**（SnowCat 实测，值得记下来对照）：

1. **`package.json` 的 `main` 字段弃用**：launcher 硬编码加载 `asar/app_launcher/index.js`，改 main 无效；
2. **RSA-2048 文件完整性校验**：`application.json` 签名表覆盖 `application.asar / major.node / package.json / wrapper.node`，改动触发「文件已损坏」；
3. **应用目录 DLL 白名单**：`winmm` / `dbghelp` 等代理 DLL 放进应用目录，QQ 加载即死；
4. **运行期代码注入拦截**：远程线程注入模块表能挂、`DllMain` 不执行；远程调导出函数 `0xC0000229`（进程自杀），无 CIG/ACG 标志，疑似壳内自检；
5. **环境变量过滤**：`NODE_OPTIONS` / `ELECTRON_RUN_AS_NODE` 被 launcher 吞掉。

> 本机崩溃签名（`0x80000003` + `no-sandbox` 字符串）与 9.9.37 的 `0xC0000229` 不同，更像 9.9.33/9.9.35 这一代的**沙箱/注入校验**在特定状态下触发了 fail-fast。也就是说：本机 QQ 9.9.33 本身可能已经「带病」，不一定是 9.9.37 才有的新防线。

## 3. 工具侧现状与应对能力

| 工具 | 当前状态 | 能应对到哪个版本 | 备注 |
| --- | --- | --- | --- |
| **NapCat（原版）** | 上游 2026-11-10 停更（Ending）、11-12 清空仓库；归档镜像保留 v4.15.0–v4.18.42 源码与镜像 | 官方口径 ≈ **9.9.33/9.9.35**；9.9.37 不在偏移表里 | 我们本机 4.18.42 已失败；源码重建 4.18.33 也失败（本机状态问题） |
| **SnowLuma** | 仓库 2026-11-10 404 | 原 NapCat 能力扩展 | 能力已并入 SnowCat |
| **SnowCat（雪猫）** | 社区接力维护，MIT 全开源；**QQ 9.9.37-54395 全功能在役** | **9.9.37**（V8 通道） | 注入方式：`winmm.dll` 侧加载 + MinHook `v8::ScriptCompiler::Compile*`，在解密后 JS 编译前注入引导脚本；QQ 本体零改动；自带 OneBot v11 / MCP / WebUI 6099 |
| **LLBot（LuckyLillia）** | 本机已有：`tmp\lucky`（9.0.12，WebUI 3081） | 支持 OneBot11/GoCQ、Milky、Satori；**官方机器人模式**（填 AppID/AppSecret） | 本机安装时提示「qq-official 还没有填写 AppID 和 AppSecret」——这就是官方机器人路线 |
| **QQ 官方机器人** | 腾讯开放平台（q.qq.com），审核制 | 官方持续维护 | 需注册/审核拿 AppID/AppSecret；私聊（C2C）权限需申请，群聊需把机器人拉进群；合规、无封号风险 |

## 4. 备选路线（按落地成本排序）

### A. QQ 官方机器人（合规优先，推荐先定这个方向）

- **做什么**：在 [QQ 机器人开放平台](https://q.qq.com/) 注册一个机器人，拿到 `AppID` / `AppSecret`（私聊能力需要额外申请）；用 LLBot 的 `qq-official` 模式托管，或在 DSH 侧直接接官方 SDK（如 [tencent-connect/botpy](https://github.com/tencent-connect/botpy)）。
- **接入我们现有代码**：LLBot 对外提供 OneBot v11 接口，`packages/dafeiyu-qq` 的适配器是 OneBot 反向 WS 服务端（NapCat 连它）；需要确认 LLBot 能否配成「OneBot 11 客户端」连到 `ws://127.0.0.1:8080`。能连就**几乎是零改造**，不能连就在适配器里加一个「OneBot 正向 WS/HTTP 客户端」的小适配层。
- **局限**：官方机器人的私聊要用户先加机器人好友/在允许场景；消息形态受平台限制；审核与能力开通需要时间。
- **下一步**：需要你提供 AppID/AppSecret（或先注册好），我再做联调。

### B. 主通道切到微信个人号（已在役，最快可用）

- 本仓库 `packages/dafeiyu-wechat` 的微信个人号通道**本机已实测通过**（私聊、工具权限分级、表情包、面板配置都齐）。
- 代价：QQ 上的联系人（如 `1919535768`、`2302214582`）联系不到；B 站日报推送目标要改到微信。
- **下一步**：确认要切的话，我把日报/问候/漏回补答的目标从 QQ 改成微信，并在面板把微信通道设为默认。

### C. SnowCatQQ V8 通道（继续个人号，但要换注入框架）

- 用 [SnowCat 雪猫](https://github.com/DandanLLab/SnowCatQQ)（MIT，全开源）替代 NapCat：官方 QQ **9.9.37-54395** 原样运行，`winmm.dll` 侧加载 + V8 编译器 hook，OneBot v11 对外。
- 它自带 `dsh-channel-qq` 插件，本来就是给 DSH 生态准备的；`packages/dafeiyu-qq` 的 OneBot 适配器大概率能直接对接（反向 WS）。
- 代价：要装官方 QQ 9.9.37 + SnowCat 发布包；仍是第三方客户端，有封号风险（SnowCat 自己也在文档里明说不保证账号安全）；需要重新登录扫码。
- **下一步**：如果你选这条，我先在隔离目录（`tmp\snowcat-*`）里搭一套验证，不碰现有 QQ 安装。

### D. 钉 QQ 9.9.35-52892 + NapCat 4.18.x（社区已验证的老组合）

- SnowCat 审计记录的现役稳定组合：QQ `9.9.35-52892` + NapCat `4.18.28`。
- 本机现在卡在 9.9.33 且注入崩，不排除是这台机器的 QQ 安装状态坏了；如果能在**独立便携目录**里装一份 9.9.35，再配 NapCat 4.18.28/4.18.33，有可能恢复。
- 代价：QQ 9.9.35 官方安装包不一定还能下（官网只给最新），要冒「装完又被自动更新到 9.9.37」的风险；收益不确定（本机 4.18.33 对 9.9.33 都失败了）。
- **下一步**：作为 C 的备选，先验证能否拿到 9.9.35 的干净包。

### E. 换机器 / 服务器跑 QQ

- 符合已有设计：[服务器部署设计](superpowers/specs/2026-12-04-server-deployment-design.md)、[服务器选型与远程访问](superpowers/specs/2026-12-05-server-sourcing-and-remote-access.md)。
- 但注意：9.9.37 之后「换机器」不解决问题——问题在 QQ 版本与注入通道，不在本机；只有目标机装**老版本 QQ**才有意义。
- 优先级降到 A/C 之后。

## 5. 建议路线

1. **短期**：A（官方机器人）为主，B（微信）作为「今晚就能说话」的兜底；两者不冲突，可以同时存在。
2. **如果一定要继续用个人 QQ 号**：C（SnowCat V8），接受封号风险与维护成本。
3. **D/E 只作为实验**，不投入正式改造。
4. 本机 NapCat 相关产物（`napcat-shell`、`tmp\napcat-shell-41833` 重建版、`tmp\qq-update-parked-2` 回滚包）先保留，等方向定了再清理。

## 6. 参考

- [SnowCat 雪猫（GitHub）](https://github.com/DandanLLab/SnowCatQQ) · [从 P1 到 V8：一条注入通道的完整攻关实录](https://github.com/DandanLLab/SnowCatQQ/blob/main/docs-open/dev/FROM-P1-TO-V8.md) · [架构审计](https://github.com/dandanllab/snowcatqq/blob/main/docs-open/dev/ARCHITECTURE-AUDIT.md)
- [NapCatQQ 归档（XingYunStar）](https://github.com/XingYunStar/NapCatQQ)（v4.15.0–v4.18.42 源码/镜像）
- [napcat-qq-bridge：QQ 9.9.33-52230 + NapCat 4.18.33 的版本对照与踩坑](https://www.dshplugin.store/plugin/shenshui-deng/napcat-qq-bridge)
- [LLBot（LuckyLillia）文档](https://doc.llonebot.com/) · [luckylillia.com](https://luckylillia.com/)
- [QQ 机器人开放平台](https://q.qq.com/) · [QQ 开放平台文档](https://bot.q.qq.com/wiki/) · [tencent-connect/botpy](https://github.com/tencent-connect/botpy)

> 说明：以上版本结论来自社区公开记录（SnowCat 源码文档、NapCat 归档、插件商店的实测表），不是腾讯官方文档；「哪个版本开始封」的精确分界可能因灰度/账号/热更新而不同，文中已标注证据强弱。
