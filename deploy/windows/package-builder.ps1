#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.Text = '大肥鱼安装包制作工具'
$form.Size = New-Object System.Drawing.Size(700, 480)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$font = New-Object System.Drawing.Font('Microsoft YaHei UI', 9)
$form.Font = $font
function Add-Label([string]$text, [int]$x, [int]$y, [int]$w, [int]$h) {
    $label = New-Object System.Windows.Forms.Label
    $label.Text = $text; $label.SetBounds($x, $y, $w, $h); $form.Controls.Add($label)
}
function Add-TextBox([string]$text, [int]$x, [int]$y, [int]$w) {
    $box = New-Object System.Windows.Forms.TextBox
    $box.Text = $text; $box.SetBounds($x, $y, $w, 28); $form.Controls.Add($box); return $box
}
function Add-Browse([System.Windows.Forms.TextBox]$box, [int]$y, [string]$description) {
    $button = New-Object System.Windows.Forms.Button
    $button.Text = '选择…'; $button.SetBounds(560, $y, 95, 29)
    $button.Tag = @($box, $description)
    $button.Add_Click({
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        $dialog.Description = $this.Tag[1]
        $dialog.ShowNewFolderButton = $true
        if (Test-Path -LiteralPath $this.Tag[0].Text -PathType Container) { $dialog.SelectedPath = $this.Tag[0].Text }
        if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $this.Tag[0].Text = $dialog.SelectedPath }
        $dialog.Dispose()
    })
    $form.Controls.Add($button)
}
Add-Label '项目来源（本地工作区，不会自动同步服务器）' 20 18 520 25
$source = Add-TextBox ([IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))) 20 47 525
Add-Browse $source 46 '选择大肥鱼项目目录'
Add-Label '安装包输出目录（必须为空，不会覆盖现有文件）' 20 92 520 25
$out = Add-TextBox '' 20 121 525
Add-Browse $out 120 '选择空文件夹作为安装包输出目录'
$persona = New-Object System.Windows.Forms.CheckBox
$persona.Text = '附加当前人设及其版本记录'; $persona.SetBounds(20, 167, 600, 28); $form.Controls.Add($persona)
$history = New-Object System.Windows.Forms.CheckBox
$history.Text = '附加会话、聊天归档和记忆（含隐私）'; $history.SetBounds(20, 200, 600, 28); $form.Controls.Add($history)
Add-Label '默认不附加以上资料或凭据；源码中的硬编码敏感信息仍需自行检查。' 20 240 640 28
Add-Label '注意：安装包的固定口令不是保密措施。请仅放在可信电脑和存储位置。' 20 268 640 28
Add-Label '目标：普通 Windows 电脑；不会自动启用 SSH 或系统级开机任务。' 20 306 640 28
$build = New-Object System.Windows.Forms.Button
$build.Text = '开始制作'; $build.SetBounds(455, 352, 95, 35)
$build.Add_Click({
    if (-not $source.Text.Trim() -or -not $out.Text.Trim()) {
        [void][System.Windows.Forms.MessageBox]::Show('请选择项目目录和空的输出目录。', '缺少目录')
        return
    }
    if ($persona.Checked -or $history.Checked) {
        $answer = [System.Windows.Forms.MessageBox]::Show('所选资料会被复制进安装包。固定口令不提供有效保密。确认继续？', '个人资料', 'YesNo', 'Warning')
        if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
    }
    $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $form.Close()
})
$form.Controls.Add($build)
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = '取消'; $cancel.SetBounds(560, 352, 95, 35)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
$form.Controls.Add($cancel); $form.CancelButton = $cancel
if ($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { exit 1 }
$argsMap = @{ Source=$source.Text.Trim(); OutDir=$out.Text.Trim(); Target='Local' }
if ($persona.Checked) { $argsMap.IncludePersona = $true }
if ($history.Checked) { $argsMap.IncludeHistory = $true }
try {
    & (Join-Path $PSScriptRoot 'build-portable.ps1') @argsMap
    [void][System.Windows.Forms.MessageBox]::Show("制作完成：`n$($out.Text)`n`n将整个文件夹复制到新电脑，双击「双击安装.cmd」。安装仍需联网。", '制作完成')
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    [void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, '制作失败', 'OK', 'Error')
    exit 1
}
