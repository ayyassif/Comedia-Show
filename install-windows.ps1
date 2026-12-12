# Installs (or updates) the standup bot on Windows. No admin rights needed.
# The bot does not stay running: Task Scheduler starts it when you log in and at 00:10 every
# night (or as soon as the PC is back, if it was off or asleep). Each run takes ~2 seconds.
# Easiest: double-click install-windows.cmd. Run it again after editing .env or updating.
#   Remove it:  powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$Dir = $PSScriptRoot
Set-Location $Dir
$TaskName = 'Standup bot'
$Shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) 'Standup bot.lnk'
$SvcDir = Join-Path $Dir '.service'
$Wscript = Join-Path $env:WINDIR 'System32\wscript.exe'
$Vbs = Join-Path $SvcDir 'run-hidden.vbs'

function Stop-Bot {
  Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and ($_.CommandLine -like "*$SvcDir\run-bot.cmd*" -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$Dir\bot.js*"))
  } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
function Remove-Autostart {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item $Shortcut -ErrorAction SilentlyContinue
}

if ($Uninstall) {
  Remove-Autostart; Stop-Bot
  Remove-Item $SvcDir -Recurse -ErrorAction SilentlyContinue
  Write-Host 'Removed. The bot will no longer run.'
  exit 0
}

# 1. Node.js 22+
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Write-Host 'Node.js is not installed. Install the LTS version (22 or newer) from https://nodejs.org, then run this again.'; exit 1 }
$Node = $nodeCmd.Source
$major = [int](& $Node -p 'process.versions.node.split(".")[0]')
if ($major -lt 22) { Write-Host "Node $(& $Node -v) found, but version 22 or newer is needed. Install it from https://nodejs.org."; exit 1 }

# 2. settings (.env holds the bot token: only you may read it)
$envFile = Join-Path $Dir '.env'
if (-not (Test-Path $envFile)) {
  Copy-Item (Join-Path $Dir '.env.example') $envFile
  & icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
  Write-Host 'Created .env and opened it in Notepad. Fill in your token, channel ID and the two links'
  Write-Host '(see README.md), save it, then run this installer again.'
  Start-Process notepad.exe $envFile
  exit 0
}
& icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
Write-Host 'Checking .env, the token, the channels and the sheet...'
& $Node bot.js --check
if ($LASTEXITCODE -ne 0) { Write-Host ''; Write-Host 'Fix the problem above, then run this installer again.'; exit 1 }

# 3. hidden launcher: run-bot.cmd writes to bot.log; run-hidden.vbs runs it without a window
New-Item -ItemType Directory -Force $SvcDir | Out-Null
$cmdPath = Join-Path $SvcDir 'run-bot.cmd'
@"
@echo off
cd /d "$Dir"
if exist bot.log for %%A in (bot.log) do if %%~zA GTR 2000000 move /y bot.log bot.log.old >nul
"$Node" "$Dir\bot.js" %* >> bot.log 2>&1
"@ | Set-Content -Path $cmdPath -Encoding ASCII
@'
Dim args : args = ""
If WScript.Arguments.Count > 0 Then args = WScript.Arguments(0)
CreateObject("WScript.Shell").Run "cmd /c """"__CMD__"" " & args & """", 0, True
'@.Replace('__CMD__', $cmdPath) | Set-Content -Path $Vbs -Encoding ASCII

# 4. schedule it: at log-in + every night at 00:10, catching up after sleep / power-off
Remove-Autostart; Stop-Bot
$mode = 'task'
try {
  $user = "$env:USERDOMAIN\$env:USERNAME"
  $action = New-ScheduledTaskAction -Execute $Wscript -Argument "`"$Vbs`"" -WorkingDirectory $Dir
  $triggers = @((New-ScheduledTaskTrigger -Daily -At '00:10'), (New-ScheduledTaskTrigger -AtLogOn -User $user))
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 3) -MultipleInstances IgnoreNew -Priority 7
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal `
    -Description 'Daily standup Discord bot: runs ~2 seconds at log-in and at 00:10, then exits.' | Out-Null
  Start-ScheduledTask -TaskName $TaskName   # do today's work right now
} catch {
  # Task Scheduler not allowed here: start at log-in from the Startup folder instead, and let the
  # bot sleep (no CPU, ~40 MB) until 00:10 each night.
  $mode = 'startup'
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($Shortcut)
  $lnk.TargetPath = $Wscript
  $lnk.Arguments = "`"$Vbs`" --stay"
  $lnk.WorkingDirectory = $Dir
  $lnk.Description = 'Daily standup Discord bot'
  $lnk.Save()
  Start-Process -FilePath $Wscript -ArgumentList "`"$Vbs`" --stay"
}

Start-Sleep -Seconds 8
Write-Host ''
if (Test-Path (Join-Path $Dir 'bot.log')) { Get-Content (Join-Path $Dir 'bot.log') -Tail 5 }
Write-Host ''
if ($mode -eq 'task') {
  Write-Host 'Installed. The bot runs when you log in and at 00:10 each night, then exits (it uses nothing in between).'
  Write-Host "  Run it now:  Start-ScheduledTask -TaskName '$TaskName'   (or Task Scheduler > Standup bot > Run)"
} else {
  Write-Host 'Installed (Startup-folder mode, because Task Scheduler is not allowed for your account).'
  Write-Host 'The bot starts when you log in, posts, then sleeps without using CPU until 00:10.'
}
Write-Host "  Its messages:  $Dir\bot.log"
Write-Host '  Remove it:     powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall'
