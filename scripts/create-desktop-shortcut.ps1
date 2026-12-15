$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop "多智能体群聊室.lnk"

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnkPath)
$sc.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$sc.Arguments = '"' + (Join-Path $projectRoot 'scripts\launch.vbs') + '"'
$sc.WorkingDirectory = $projectRoot
$sc.IconLocation = (Join-Path $projectRoot 'assets\chatroom.ico') + ',0'
$sc.Description = "启动本地多智能体群聊室 (Antigravity / Codex / dsh)"
$sc.Save()

Write-Output "Created shortcut: $lnkPath"
