#Requires -Version 5.1
<#
  安装时补丁（幂等，可反复运行）。

  为什么要有这一层：
    DaFeiYu-Setup\payload\core.7z 是「构建那一刻」的代码快照。已经发出的安装包
    （例如 2026-12-07 22:10 构建的那份）里没有 2026-12-08 修的 NapCat 凭据 bug。
    直接重装会把服务器上已经修好的代码覆盖回旧版本，装完又得手工改一遍。
    这里用「精确文本替换」在安装阶段把补丁补回去：

      - 源码里已经含 Marker（已修复）        → 跳过，不重复改；
      - 命中旧片段 Old（旧版本）             → 替换成 New，改完复查 Marker；
      - 两者都不命中（版本不认识）           → 警告；Required 的补丁缺失时安装失败。
        宁可装不上，也不装一个带已知 bug 的面板。

  由 setup-server.ps1 在「解压 + 路径改写」之后、启动服务之前调用：
    powershell -ExecutionPolicy Bypass -File apply-patches.ps1 -Root C:\DaFeiYu
  只检查、不写文件：
    powershell -ExecutionPolicy Bypass -File apply-patches.ps1 -Root C:\DaFeiYu -Check
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Root,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Say($m)  { Write-Host "[patch] $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "[ ok  ] $m" -ForegroundColor Green }
function Skip($m) { Write-Host "[skip ] $m" -ForegroundColor DarkGray }
function Warn($m) { Write-Host "[warn ] $m" -ForegroundColor Yellow }

function Read-Utf8([string]$path) {
    # File.ReadAllText 会识别并吞掉 BOM；写回时统一不带 BOM（.ts 源码原本就没有 BOM）
    return [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
}

function Write-Utf8([string]$path, [string]$text) {
    [System.IO.File]::WriteAllText($path, $text, $utf8NoBom)
}

# ===========================================================================
# 补丁表
#
# 每一条：Id / File / Marker / Required / Old / New
#   Marker   —— 修复后的特征串（判断「已经打过」）
#   Old      —— 旧代码里要替换掉的片段（必须与 payload 里的原文逐字一致）
#   New      —— 替换后的片段
# 新增补丁时照抄一段即可；Old/New 用单引号 here-string，别让内容里出现单独一行的 '@。
# ===========================================================================
$patches = @()

# ---- 0001 面板「QQ 一键重登」：凭据失效要能自愈 -----------------------------
# 现场（2026-12-08）：QQ 掉线后 NapCat 02:59 重启，面板进程（12-07 22:38 起）还攥着旧
# Credential。NapCat 拒凭据回的是 HTTP 200 + {"code":-1,"message":"Unauthorized"}，旧代码
# 只认 401，于是永不自愈 ——「获取二维码」每次只弹 Unauthorized，扫码重登整个用不了。
$p1Old = @'
function at(): string {
  return new Date().toISOString();
}
'@
$p1New = @'
function at(): string {
  return new Date().toISOString();
}

/**
 * NapCat 拒绝 Credential 的判定。
 *
 * 实测（本机 6099，2026-12-08）：NapCat 重启后旧 Credential 失效，它是回
 * **HTTP 200 + `{"code":-1,"message":"Unauthorized"}`**，不是 401。只盯 401 的话，
 * 面板会拿着一个永远无效的 Credential 一直请求，每次都说「Unauthorized」，
 * 二维码也永远取不到——用户看到的就是「掉线后扫码重登用不了」。
 * 403 一并算进来（前置代理/不同版本可能这么回）。
 */
export function credentialRejected(result: NapCatResult): boolean {
  if (result.upstreamStatus === 401 || result.upstreamStatus === 403) return true;
  if (!result.reachable) return false;
  return /unauthori[sz]ed/i.test(`${result.message ?? ""} ${result.error ?? ""}`);
}
'@
$patches += @{
    Id       = '0001a-napcat-credential-rejected'
    File     = 'packages\dafeiyu-panel\src\napcat.ts'
    Marker   = 'export function credentialRejected'
    Required = $true
    Old      = $p1Old
    New      = $p1New
}

$p2Old = @'
    let result = await request(path, body, credential, stamp);
    if (result.upstreamStatus === 401) {
      // Credential 过期（NapCat 重启过）：重登一次再试，避免把过期误报成「QQ 没登录」。
      const outcome = await login(token);
      if (!outcome.ok) return loginFailure(outcome, stamp);
      credential = outcome.credential;
      result = await request(path, body, credential, stamp);
    }
    return result;
'@
$p2New = @'
    let result = await request(path, body, credential, stamp);
    if (credentialRejected(result)) {
      // Credential 过期（NapCat / WebUI 重启过）：重登一次再试，避免把过期误报成「QQ 没登录」。
      // 只重登一次：换来的新 Credential 仍被拒，就照实报，别在循环里空转。
      credential = null;
      const outcome = await login(token);
      if (!outcome.ok) return loginFailure(outcome, stamp);
      credential = outcome.credential;
      result = await request(path, body, credential, stamp);
      if (credentialRejected(result)) {
        return {
          ...result,
          error:
            "换新凭据后 NapCat 仍拒绝（Unauthorized）：WebUI 令牌可能刚被改过。" +
            "确认 napcat-shell/config/webui.json 的 token，改完重启面板再试。",
        };
      }
    }
    return result;
'@
$patches += @{
    Id       = '0001b-napcat-relogin-retry'
    File     = 'packages\dafeiyu-panel\src\napcat.ts'
    Marker   = 'if (credentialRejected(result)) {'
    Bug      = 'if (result.upstreamStatus === 401) {'
    Required = $true
    Old      = $p2Old
    New      = $p2New
}

# ---- 0002 登录被限流：别误报成「WebUI 令牌不匹配」-------------------------
# 连点几次后 NapCat 回 {"code":-1,"message":"login rate limit"}；旧代码一律翻译成
# 「令牌不匹配」，把人往改令牌的方向带 —— 其实等一分钟再点就好。
$p3Old = @'
  /** 把登录失败翻译成面板能直接照做的两条不同结论。 */
  function loginFailure(outcome: Extract<LoginOutcome, { ok: false }>, stamp: string): NapCatResult {
    if (outcome.kind === "unreachable") {
      return {
        ok: false,
        reachable: false,
        configured: true,
        error:
          `NapCat WebUI 连不上（127.0.0.1:6099）：${outcome.error}。` +
          "NapCat 没起来或注入失败时不会有二维码——先把 NapCat 启起来（它起不来时重登一定失败）。",
        at: stamp,
      };
    }
    return {
      ok: false,
      reachable: true,
      configured: true,
      upstreamStatus: outcome.status,
      message: outcome.message,
      error:
        "NapCat WebUI 拒绝登录（WebUI 令牌不匹配）：令牌在 napcat-shell/config/webui.json，" +
        "改完重启面板再试。",
      at: stamp,
    };
  }
'@
$p3New = @'
  /** 把登录失败翻译成面板能直接照做的不同结论。 */
  function loginFailure(outcome: Extract<LoginOutcome, { ok: false }>, stamp: string): NapCatResult {
    if (outcome.kind === "unreachable") {
      return {
        ok: false,
        reachable: false,
        configured: true,
        error:
          `NapCat WebUI 连不上（127.0.0.1:6099）：${outcome.error}。` +
          "NapCat 没起来或注入失败时不会有二维码——先把 NapCat 启起来（它起不来时重登一定失败）。",
        at: stamp,
      };
    }
    // 实测：连续登录会回 HTTP 200 + {"code":-1,"message":"login rate limit"}。
    // 以前一律说「令牌不匹配」，把人往改令牌的方向带——其实等一分钟就好。
    if (/rate ?limit|too many|频繁/i.test(outcome.message ?? "")) {
      return {
        ok: false,
        reachable: true,
        configured: true,
        upstreamStatus: outcome.status,
        message: outcome.message,
        error: "NapCat WebUI 登录被限流（短时间内登录次数过多）：等一分钟再点，别连点。令牌没有问题，不用改。",
        at: stamp,
      };
    }
    return {
      ok: false,
      reachable: true,
      configured: true,
      upstreamStatus: outcome.status,
      message: outcome.message,
      error:
        "NapCat WebUI 拒绝登录（WebUI 令牌不匹配）：令牌在 napcat-shell/config/webui.json，" +
        "改完重启面板再试。",
      at: stamp,
    };
  }
'@
$patches += @{
    Id       = '0002-napcat-rate-limit-message'
    File     = 'packages\dafeiyu-panel\src\napcat.ts'
    Marker   = 'NapCat WebUI 登录被限流'
    Bug      = '把登录失败翻译成面板能直接照做的两条不同结论'
    Required = $true
    Old      = $p3Old
    New      = $p3New
}

# ---- 0003 文件头注释（只影响可读性，非必需）--------------------------------
$p4Old = ' *   - Credential 失效（HTTP 401）时自动重登一次，不把「凭据过期」误报成「QQ 没登录」。'
$p4New = @'
 *   - Credential 失效时自动重登一次，不把「凭据过期」误报成「QQ 没登录」。注意 NapCat 把
 *     「凭据被拒」写成 HTTP 200 + `{code:-1,message:"Unauthorized"}`，判定见 `credentialRejected`。
'@
$patches += @{
    Id       = '0003-napcat-header-comment'
    File     = 'packages\dafeiyu-panel\src\napcat.ts'
    Marker   = '「凭据被拒」写成 HTTP 200'
    Required = $false
    Old      = $p4Old
    New      = $p4New
}

# ===========================================================================
# 执行
# ===========================================================================
if (-not (Test-Path -LiteralPath $Root)) { throw "目标根目录不存在：$Root" }

Say ("补丁目标：$Root" + $(if ($Check) { '（只检查，不写入）' } else { '' }))

$applied = 0
$skipped = 0
$missing = @()

foreach ($p in $patches) {
    $path = Join-Path $Root $p.File
    if (-not (Test-Path -LiteralPath $path)) {
        Warn ("{0}：找不到 {1}" -f $p.Id, $p.File)
        continue
    }

    $text = Read-Utf8 $path
    $usesCrlf = $text.Contains("`r`n")
    $norm = $text.Replace("`r`n", "`n")

    if ($norm.Contains($p.Marker)) {
        Skip ("{0}：已打过" -f $p.Id)
        $skipped++
        continue
    }

    $old = $p.Old.Replace("`r`n", "`n").Trim("`n")
    $new = $p.New.Replace("`r`n", "`n").Trim("`n")

    if (-not $norm.Contains($old)) {
        # 不是已知旧版本，也不是已知新版本：可能是别的修法/更新版本，收尾时再判定风险。
        Warn ("{0}：找不到待替换的旧片段（代码版本不认识），未改动 {1}" -f $p.Id, $p.File)
        continue
    }

    $patched = $norm.Replace($old, $new)
    if (-not $patched.Contains($p.Marker)) {
        Warn ("{0}：替换后仍未找到特征串，放弃写入" -f $p.Id)
        $missing += ("{0}（替换后校验失败）" -f $p.Id)
        continue
    }

    if (-not $Check) {
        $out = if ($usesCrlf) { $patched.Replace("`n", "`r`n") } else { $patched }
        Write-Utf8 $path $out
    }
    Ok ("{0}：已打上" -f $p.Id)
    $applied++
}

# 收尾复查（-Check 模式没写盘，以循环里的结果为准）：
#   - 特征串在 → 已修复；
#   - 特征串不在、但「已知旧 bug」的特征还在 → 真的没修上，安装失败；
#   - 两个都不在 → 代码是别的版本/别的修法，警告但不拦安装。
if (-not $Check) {
    foreach ($p in $patches | Where-Object { $_.Required }) {
        $path = Join-Path $Root $p.File
        if (-not (Test-Path -LiteralPath $path)) { $missing += ("{0}（文件缺失）" -f $p.Id); continue }
        $text = Read-Utf8 $path
        if ($text.Contains($p.Marker)) { continue }
        if ($p.Bug -and $text.Contains($p.Bug)) {
            $missing += ("{0}（旧 bug 仍在）" -f $p.Id)
        } else {
            Warn ("{0}：既没有修复特征串、也没有已知旧 bug 特征，按「已是别的修法」处理" -f $p.Id)
        }
    }
}

if ($missing.Count -gt 0) {
    throw ("安装时补丁未打全：" + ($missing -join ', ') +
        "。这份 payload\core.7z 可能来自旧代码，而且回调不到已知的旧片段。" +
        "请用当前仓库重新构建安装包（deploy\windows\build-installer.ps1），" +
        "或人工核对 $Root\packages\dafeiyu-panel\src\napcat.ts 后重跑安装。")
}

if ($Check) {
    Say ("检查完成：可打 {0} 条，已存在 {1} 条（未写入）" -f $applied, $skipped)
} else {
    Say ("完成：新打 {0} 条，已存在 {1} 条" -f $applied, $skipped)
}
