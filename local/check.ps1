$ErrorActionPreference='Stop'
$secure=(Get-Content -LiteralPath 'D:\Nalogi\config\settings.dpapi' -Raw).Trim() | ConvertTo-SecureString
$settings=[System.Net.NetworkCredential]::new('', $secure).Password | ConvertFrom-Json
$url='https://market-ptz.tail16afd4.ts.net:8443'
function Send-Storage($payload){
 $body=$payload|ConvertTo-Json -Depth 20 -Compress
 $timestamp=[string][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
 $nonce=[guid]::NewGuid().ToString('N')
 $hmac=[System.Security.Cryptography.HMACSHA256]::new([System.Text.Encoding]::UTF8.GetBytes($settings.storageSecret))
 $signature=[BitConverter]::ToString($hmac.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($timestamp+"`n"+$nonce+"`n"+$body))).Replace('-','').ToLower()
 Invoke-RestMethod -Uri ($url+'/query') -Method Post -ContentType 'application/json; charset=utf-8' -Headers @{'x-nalogi-time'=$timestamp;'x-nalogi-nonce'=$nonce;'x-nalogi-signature'=$signature} -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 30
}
$connection=Send-Storage @{op='connect'}
try{
 Send-Storage @{op='query';session=$connection.session;sql='BEGIN';params=@()} | Out-Null
 Send-Storage @{op='query';session=$connection.session;sql='CREATE TEMP TABLE nalogi_connection_check (value text,payload bytea) ON COMMIT DROP';params=@()} | Out-Null
 Send-Storage @{op='query';session=$connection.session;sql='INSERT INTO nalogi_connection_check VALUES($1,$2)';params=@('Проверка базы',@{__nalogi_bytes='AQIDBA=='})} | Out-Null
 $result=Send-Storage @{op='query';session=$connection.session;sql='SELECT value,payload,current_database() AS database FROM nalogi_connection_check';params=@()}
 if($result.rows[0].value -ne 'Проверка базы' -or $result.rows[0].payload.__nalogi_bytes -ne 'AQIDBA=='){throw 'Round trip failed'}
 Send-Storage @{op='query';session=$connection.session;sql='ROLLBACK';params=@()} | Out-Null
 [pscustomobject]@{Database=$result.rows[0].database;Unicode=$true;FileBytes=$true;TransactionRollback=$true;Tunnel=$true}|ConvertTo-Json -Compress
}finally{Send-Storage @{op='release';session=$connection.session}|Out-Null}
try{Invoke-RestMethod -Uri ($url+'/query') -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 15|Out-Null;throw 'Unauthenticated access unexpectedly allowed'}catch{if([int]$_.Exception.Response.StatusCode -eq 403){Write-Output 'Unsigned requests rejected'}else{throw}}
