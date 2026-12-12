# Installs (or updates) the standup bot on Windows. No admin rights needed.
# It starts hidden every time you log in, and restarts by itself if it stops.
# Easiest: double-click install-windows.cmd. Run it again after editing .env or updating.
#   Stop it:    powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Stop
#   Remove it:  powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall
param([switch]$Stop, [switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$Dir = $PSScriptRoot
Set-Location $Dir
$Startup = [Environment]::GetFolderPath('Startup')
$Shortcut = Join-Path $Startup 'Standup bot.lnk'
$SvcDir = Join-Path $Dir '.service'

function Stop-Bot {
  # the restart loop first, then the bot itself (only this folder's copy)
  $procs = Get-CimInstance Win32_Process | Where-Object {
    $_.CommandLine -and (
      $_.CommandLine -like "*$SvcDir\run-bot.cmd*" -or
      ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$Dir\bot.js*"))
  }
  foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Stop -or $Uninstall) {
  Stop-Bot
  if ($Uninstall) { Remove-Item $Shortcut -ErrorAction SilentlyContinue; Remove-Item $SvcDir -Recurse -ErrorAction SilentlyContinue; Write-Host 'Removed. The bot will no longer start with Windows.' }
  else { Write-Host 'Stopped. It starts again at your next login (or run this installer again).' }
  exit 0
}

# 1. Node.js 22+
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { Write-Host 'Node.js is not installed. Install the LTS version (22 or newer) from https://nodejs.org, then run this again.'; exit 1 }
$Node = $nodeCmd.Source
$major = [int](& $Node -p 'process.versions.node.split(".")[0]')
if ($major -lt 22) { Write-Host "Node $(& $Node -v) found, but version 22 or newer is needed. Install it from https://nodejs.org."; exit 1 }

# 2. packages
Write-Host 'Installing packages...'
& npm ci --omit=dev --no-fund --no-audit --loglevel=error
if ($LASTEXITCODE -ne 0) { Write-Host 'npm install failed (see above).'; exit 1 }

# 3. settings (.env holds the bot token: only you may read it)
$envFile = Join-Path $Dir '.env'
if (-not (Test-Path $envFile)) {
  Copy-Item (Join-Path $Dir '.env.example') $envFile
  & icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
  Write-Host ''
  Write-Host 'Created .env and opened it in Notepad. Fill in your token, channel ID and the two links'
  Write-Host '(see README.md), save it, then run this installer again.'
  Start-Process notepad.exe $envFile
  exit 0
}
& icacls $envFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
& $Node bot.js --check
if ($LASTEXITCODE -ne 0) { Write-Host ''; Write-Host 'Fix .env, then run this installer again.'; exit 1 }

# 4. launcher: a restart loop (stops on exit code 78 = a problem in .env), run hidden
New-Item -ItemType Directory -Force $SvcDir | Out-Null
$cmd = @"
@echo off
cd /d "$Dir"
:loop
if exist bot.log for %%A in (bot.log) do if %%~zA GTR 5000000 move /y bot.log bot.log.old >nul
"$Node" "$Dir\bot.js" >> bot.log 2>&1
if %ERRORLEVEL%==78 exit /b 78
ping -n 31 127.0.0.1 >nul
goto loop
"@
Set-Content -Path (Join-Path $SvcDir 'run-bot.cmd') -Value $cmd -Encoding ASCII
$vbs = "CreateObject(""WScript.Shell"").Run ""cmd /c """"$SvcDir\run-bot.cmd"""""", 0, False"
Set-Content -Path (Join-Path $SvcDir 'start-hidden.vbs') -Value $vbs -Encoding ASCII

# 5. start with Windows: a shortcut in your Startup folder
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut($Shortcut)
$lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$lnk.Arguments = '"' + (Join-Path $SvcDir 'start-hidden.vbs') + '"'
$lnk.WorkingDirectory = $Dir
$lnk.Description = 'Daily standup Discord bot'
$lnk.Save()

# 6. (re)start now
Stop-Bot
Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + (Join-Path $SvcDir 'start-hidden.vbs') + '"')
Start-Sleep -Seconds 8
Write-Host ''
$running = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like "*$Dir\bot.js*" }
if ($running) { Write-Host 'The bot is running and will start by itself whenever you log in to Windows.' }
else { Write-Host 'The bot did not start. Its last messages:' }
if (Test-Path (Join-Path $Dir 'bot.log')) { Get-Content (Join-Path $Dir 'bot.log') -Tail 8 }
Write-Host ''
Write-Host "  Its messages:  $Dir\bot.log"
Write-Host '  Restart it:    run this installer again'
Write-Host '  Stop / remove: see the top of install-windows.ps1'
