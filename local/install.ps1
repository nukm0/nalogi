param([Parameter(Mandatory=$true)][string]$BootstrapPath)
$ErrorActionPreference = 'Stop'
$rootPath='D:\Nalogi'
$sourcePath=Split-Path -Parent $PSScriptRoot
$config=Get-Content -LiteralPath $BootstrapPath -Raw | ConvertFrom-Json
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls $rootPath /inheritance:r /grant:r "*$($sid):(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
$configEncrypted=(@{databasePassword=$config.databasePassword;storageSecret=$config.storageSecret}|ConvertTo-Json -Compress) | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString
Set-Content -LiteralPath "$rootPath\config\settings.dpapi" -Value $configEncrypted -Encoding utf8
Copy-Item -LiteralPath "$sourcePath\node_modules" -Destination "$rootPath\runtime\node_modules" -Recurse -Force
Copy-Item -LiteralPath "$PSScriptRoot\storage-server.cjs","$PSScriptRoot\supervisor.cjs","$PSScriptRoot\start.ps1" -Destination "$rootPath\runtime" -Force
$pg="$rootPath\runtime\pgsql\bin"
$pwFile="$rootPath\config\init-password.tmp"
try {
 if (!(Test-Path -LiteralPath "$rootPath\data\postgres\PG_VERSION")) {
  [System.IO.File]::WriteAllText($pwFile,$config.databasePassword,[System.Text.UTF8Encoding]::new($false))
  & "$pg\initdb.exe" '-D' "$rootPath\data\postgres" '-U' 'nalogi_owner' '--encoding=UTF8' '--locale=C' '--auth=scram-sha-256' "--pwfile=$pwFile" '--no-instructions' | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Database initialization failed'}
  Add-Content -LiteralPath "$rootPath\data\postgres\postgresql.conf" -Value "\nlisten_addresses = '127.0.0.1'\nport = 56539\npassword_encryption = 'scram-sha-256'\n".Replace('\n',[Environment]::NewLine)
 }
} finally { if(Test-Path -LiteralPath $pwFile){Remove-Item -LiteralPath $pwFile -Force} }
$statusProcess = Start-Process -FilePath "$pg\pg_ctl.exe" -ArgumentList @('-D',"$rootPath\data\postgres",'status') -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput "$rootPath\logs\pg-status.log" -RedirectStandardError "$rootPath\logs\pg-status-error.log"
if($statusProcess.ExitCode -ne 0){
 $startProcess=Start-Process -FilePath "$pg\pg_ctl.exe" -ArgumentList @('-D',"$rootPath\data\postgres",'-l',"$rootPath\logs\postgres.log",'-w','start') -WindowStyle Hidden -Wait -PassThru -RedirectStandardOutput "$rootPath\logs\pg-start.log" -RedirectStandardError "$rootPath\logs\pg-start-error.log"
 if($startProcess.ExitCode -ne 0){throw 'Database startup failed'}
}
$env:PGPASSWORD=$config.databasePassword
$existingDatabase = & "$pg\psql.exe" '-w' '-h' '127.0.0.1' '-p' '56539' '-U' 'nalogi_owner' '-d' 'postgres' '-At' '-c' "SELECT datname FROM pg_database WHERE datname='nalogi'"
if($LASTEXITCODE -ne 0){throw 'Database connection failed'}
if($existingDatabase -ne 'nalogi'){
 & "$pg\createdb.exe" '-w' '-h' '127.0.0.1' '-p' '56539' '-U' 'nalogi_owner' 'nalogi'
 if($LASTEXITCODE -ne 0){throw 'Database creation failed'}
}
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
$psExe='C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$action=New-ScheduledTaskAction -Execute $psExe -Argument '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File D:\Nalogi\runtime\start.ps1'
$trigger=New-ScheduledTaskTrigger -AtLogOn -User ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)
$settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'NalogiLocalDatabase' -Action $action -Trigger $trigger -Settings $settings -Description 'Local database and private storage for Nalogi in D:\Nalogi' -Force | Out-Null
& "$rootPath\runtime\start.ps1"
Write-Output 'Database and background service prepared in D:\Nalogi'
