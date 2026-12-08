# 交接：QQ 通道掉线（NapCat 注入后 QQ 启动崩溃）

- 日期：2026-12-05 22:00 左右
- 结论：**QQ 本体正常，NapCat 注入被 QQ 拒绝**——每一次注入启动，QQ 都在初始化早期 `__fastfail` 崩溃；换 NapCat 版本（4.18.42 → 源码重建 4.18.33）无效。当前系统里积压 18 个 0 线程「僵尸」QQ 进程 + NapCat 引导进程残留，管理员也杀不掉，**需要重启机器清理**。
- 后续（2026-12-05 22:15 更新）：已按上面方案重启机器，**重启后 NapCat 注入仍然崩溃**（Process resumed → Process exited，无 6099），确认不是僵尸进程问题。QQ 通道正式判死，已整理 [QQ 反第三方防护时间线与备选路线](qq-defense-timeline-and-alternatives.md)，后续按那里记录的 A/B/C/D 方案迁移。

## 1. 现场事实

| 项 | 结果 |
| --- | --- |
| QQ 单独启动（`QQ.exe --enable-logging -q 2762309558`） | ✅ 正常，208–212MB、95+ 线程、无崩溃 |
| QQ 单独启动加 `--no-sandbox` | ✅ 正常（排除「参数被 QQ 禁止」） |
| NapCat（4.18.42）注入启动 | ❌ 立刻退出，日志只到 `Process resumed` → `Process exited` |
| 源码重建的 NapCat 4.18.33 注入启动 | ❌ 同样崩（见 §4 构建） |
| `o3HookMode=0` 变体 | ❌ 同样崩 |
| 升级/清理 QQ 热更新 | ❌ 无效（把待应用 9.9.38 更新停掉、产物挪走后仍崩） |
| Windows 利用保护 / HVCI / Smart App Control | 全部未开启（`Get-ProcessMitigation -System` 全 NOTSET、HVCI=0、SAC=0），不是系统加固拦截 |

崩溃签名（Windows 应用程序日志，事件 1000，今天 25+ 次，固定不变）：

```
出错应用程序：QQ.exe 9.9.33.52230
出错模块：    QQNT.dll（9.9.33-52230）
异常代码：    0x80000003（int3 / __fastfail）
错误偏移：    0x26b6e3a
```

反汇编定位：该偏移落在 `QQNT.dll` 函数 `0x26B6DC0–0x26B6E41` 内，崩溃点字节是 `CC 0F 0B`（int3 + `__fastfail`），函数里引用了字符串 **`'no-sandbox'`** —— 说明是 QQ 自己**故意 fail-fast**（沙箱/注入校验），不是随机内存错误。崩溃发生在 NapCat 起任何日志之前，因此是本机 QQ 运行时拒绝了注入，而不是 NapCat 的业务代码出错。

## 2. 与「之前能用」的矛盾

这台机器 12-02 → 12-05 12:03 期间 NapCat 一直正常工作（12-02 的 NapCat 进程跨天存活，12-05 12:03 还在发日报）。今天 16:15 后 QQ/NapCat 掉线，18:40 机器重启，重启后**第一次注入启动就崩**，之后每次尝试都崩。推测：本次重启后 QQ 运行时的某项状态（热更新/安全策略/登录态）与 NapCat 注入不再兼容；本机无法再自证是 NapCat 版本问题（4.18.33 也崩）。

## 3. 当前状态（重启前）

- `dafeiyu-qq` 适配器：**在跑**（8080/8081），`online=false`，已连续离线 2.4h+。
- 面板 8790、路由 8787、DSH 3080：正常。
- QQ：**未运行**（所有启动尝试都崩）；18 个僵尸进程 + NapCat 引导残留，杀不掉。
- QQ 版本：固定 9.9.33-52230；**待应用的 9.9.38 热更新已停用**（`versions/config.json` 已清 `readyVersion`；产物挪到 `tmp\qq-update-parked-2\`，含 `config.json.bak` 可回滚）。

## 4. 为了修它做过的构建（可复用）

按公开记录，QQ 9.9.33-52230 应当配 NapCat **4.18.33**（本机原来是 4.18.42）。官方 release 已随上游删除，只剩源码归档，因此从 `XingYunStar/NapCatQQ` 的 `v4.18.33` tag 拉源码重建：

- 源码：`tmp\napcat-src-41833\NapCatQQ-4.18.33`
- 依赖：`pnpm install --ignore-scripts`（pnpm 12 需要 `--allow-build` 才能跑构建脚本；esbuild 二进制在 `.pnpm\@esbuild+win32-x64@0.25.12\...\esbuild.exe`）
- 坑：`napcat-vite/vite-plugin-version.js` 会 `https.get` GitHub API 拉 tag，本机网络下会**永久挂起**；用环境变量 `NAPCAT_VERSION=4.18.33` 跳过。
- 最终用 esbuild 直接打 bundle（绕开 vite 的挂起）：
  ```powershell
  esbuild packages/napcat-shell/napcat.ts --bundle --format=esm --platform=node --target=node18 `
    --tsconfig=tsconfig.base.json --outfile=tmp-build/napcat.mjs `
    --external:ws --external:express --external:electron `
    --define:import.meta.env.VITE_NAPCAT_VERSION='"4.18.33"' --minify
  ```
- 成品：`tmp\napcat-shell-41833\`（完整 shell 目录，`napcat.mjs` 是 4.18.33 bundle）。**若将来 QQ 侧恢复，可整目录替换 `napcat-shell` 直接用。**

## 5. 重启后按这个顺序验

1. 点桌面「大肥鱼 启动」（或 `dafeiyu.ps1 -Action start`）；它会拉起 router → QQ 适配器 → DSH → 面板 → NapCat。
2. 看 `logs\napcat.out.log`：
   - 成功：出现 `[NapCat] [Core] NapCat.Core Version: ...`、`WebUi User Panel Url`，6099 在听。
   - 仍是 `Process resumed` → `Process exited`：注入仍被 QQ 拒绝，本次重启没解决。
3. 看 `data/qq/control-token.txt` 对应的 `http://127.0.0.1:8081/internal/state`：`online` 应为 true。
4. 若成功但仍需扫码：打开 `http://127.0.0.1:6099/webui?token=...`（token 在 `napcat-shell/config/webui.json` 的 `token` 字段），用手机 QQ 扫 WebUI 里的码（不是 QQ 客户端弹窗）。

## 6. 若重启后仍崩，下一步选项

1. **修复/重装 QQ 9.9.33**（官方安装包：`https://qqdl.gtimg.cn/qqfile/QQNT/9.9.33/release/497e2f1f/QQ_9.9.33_260813_x64_01.exe`），排除 QQ 侧状态损坏；注意别升到 9.9.37/9.9.38（NapCat 生态对那代防护已失效）。
2. **换注入框架**：SnowCatQQ / SnowLuma 等 2026-11 之后仍在维护、针对 9.9.37+ 防护的系统（需与 `dafeiyu-qq` 适配器的 OneBot 协议对接）。
3. **迁到服务器/另一台机器**：本仓库已有 `docs/superpowers/specs/2026-12-04-server-deployment-design.md` 与 `2026-12-05-server-sourcing-and-remote-access.md`，在目标机装 QQ 9.9.33 + NapCat 4.18.33（或 Docker）。
4. 若都不行：QQ 通道降级为「官方机器人 API 或手动通道」，`dafeiyu-qq` 的补发/漏回/日报逻辑可原样保留。

## 7. 回滚点

- QQ 热更新：`tmp\qq-update-parked-2\config.json.bak`（原 `versions/config.json`）；`9.9.33-52230-9.9.38-55173.zip` 也在这个目录。
- NapCat 原壳：`D:\DaFeiYu\napcat-shell`（4.18.42，未改动，只被备份/测试目录引用）。
- 本次改动只发生在：`versions/config.json`（清 readyVersion）、`tmp\` 下的构建/测试产物、`napcat-shell\config\napcat_2762309558.json`（曾临时改 o3HookMode=0，已还原）。

## 8. 已解决（2026-12-05 22:31）

**真正根因：D:\DaFeiYu 整个目录被打了 Low Mandatory Level（低完整性）标签。** NapCat 的注入 DLL 从这个低完整性路径加载进 QQ（正常完整性进程）时，被 QQ 的自检（QQNT.dll 里引用 'no-sandbox' 的函数）以 0x80000003 / __fastfail 打掉。两个铁证：

- 把 QQ 拷到 D:\DaFeiYu\tmp 下（文件继承 Low 标签）后，**不用 NapCat、单独启动也会以同一签名崩**；
- 而 D:\Tencent\QQNT（Medium 完整性）单独启动正常。

修复过程：

1. icacls "D:\DaFeiYu\napcat-shell" /setintegritylevel (OI)(CI)M /T（各份 NapCat 目录都做一遍）；
2. icacls "D:\DaFeiYu" /setintegritylevel (OI)(CI)M（根目录改为 Medium 继承，避免以后新建目录又被降级）；
3. 把 QQ 装到 **9.9.35-52892**：官方安装包取自 a1515333102/QQ-Releases（QQ_9.9.35_260902_x64_01.exe，Authenticode 校验为 Tencent 有效签名），用 7zr 解出 payload 后覆盖到 D:\Tencent\QQNT，versions/config.json 指向 9.9.35；
4. 原 
apcat-shell（4.18.42）直接启动成功：config_current_version:9.9.35-52892、NapCat.Core Version: 4.18.42、WebUI 6099、快速登录成功；
5. 适配器重启后 online=true，NapCat 日志出现 发送 -> 私聊 (2281612947)，端到端收发实测通过。

当前状态：QQ 通道恢复（QQ 9.9.35 + NapCat 4.18.42 + 适配器 8080/8081 在线），面板 8790、路由 8787 正常。低完整性标签的来源未查明（怀疑是某次带沙箱的工具运行导致），建议以后别用低完整性方式跑仓库里的可执行组件。
## 9. 后续（2026-12-07）：换成了另一个问题

12-07 13:02 开机后 QQ 再次「连不上」，但这次 **QQ/NapCat 完全正常**（在线、持续收群消息），是 dafeiyu-qq 适配器 tsx 启动偶发挂起（进程在、8080/8081 不监听、日志只有 npm 两行）。与低完整性、QQ 版本均无关。已做：cli.ts 加四行启动阶段日志；dafeiyu.ps1 加「60 秒未监听 8081 自动重启一次」的自愈；排障步骤写入 [NapCat 指南](mvp2-qq-napcat-guide.md)。