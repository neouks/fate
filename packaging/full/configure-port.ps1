$ErrorActionPreference = 'Stop'
$lines = [IO.File]::ReadAllLines((Join-Path $PSScriptRoot '.env'))
$saved = @($lines | Where-Object { $_ -match '^FATE_PORT=' })
$port = if ($env:FATE_PORT) { $env:FATE_PORT } elseif ($saved.Count) { $saved[-1].Substring(10) } else { '8787' }
do {
    if (!$env:FATE_PORT -and ![Console]::IsInputRedirected) {
        $entered = Read-Host "Page port [$port]"
        if ($entered) { $port = $entered }
    }
    $number = 0
    $valid = $port -match '^[0-9]+$' -and [int]::TryParse($port, [ref]$number) -and $number -ge 1 -and $number -le 65535
    if (!$valid) {
        if ($env:FATE_PORT -or [Console]::IsInputRedirected) { throw 'Port must be 1-65535.' }
        Write-Host 'Port must be 1-65535.'
    }
} until ($valid)
$updated = @($lines | Where-Object { $_ -notmatch '^FATE_PORT=' }) + "FATE_PORT=$number"
[IO.File]::WriteAllLines((Join-Path $PSScriptRoot '.env'), $updated, (New-Object Text.UTF8Encoding($false)))
