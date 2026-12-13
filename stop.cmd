@echo off
set "HERE=%~dp0"
powershell -NoProfile -Command "$h=$env:HERE; Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'cmd.exe' -and $_.CommandLine -like ('*' + $h + 'start.cmd*')) -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*bot.js*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo FPL bot stopped.
