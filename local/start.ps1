$ErrorActionPreference = 'Stop'
$rootPath = 'D:\Nalogi'
$pidFile = Join-Path $rootPath 'config\supervisor.pid'
if (Test-Path -LiteralPath $pidFile) {
 $savedPid = [int](Get-Content -LiteralPath $pidFile -Raw)
 $existing = Get-CimInstance Win32_Process -Filter "ProcessId=$savedPid" -ErrorAction SilentlyContinue
 if ($existing -and $existing.CommandLine -like '*D:\Nalogi\runtime\supervisor.cjs*') { exit 0 }
}
$secure = (Get-Content -LiteralPath (Join-Path $rootPath 'config\settings.dpapi') -Raw).Trim() | ConvertTo-SecureString
$configJson = [System.Net.NetworkCredential]::new('', $secure).Password
$config = $configJson | ConvertFrom-Json
$env:NALOGI_DB_PASSWORD = $config.databasePassword
$env:NALOGI_STORAGE_SECRET = $config.storageSecret
$process = Start-Process -FilePath (Join-Path $rootPath 'runtime\node.exe') -ArgumentList @((Join-Path $rootPath 'runtime\supervisor.cjs')) -WindowStyle Hidden -PassThru -WorkingDirectory $rootPath
Set-Content -LiteralPath $pidFile -Value $process.Id -Encoding ascii
Remove-Item Env:NALOGI_DB_PASSWORD,Env:NALOGI_STORAGE_SECRET -ErrorAction SilentlyContinue
