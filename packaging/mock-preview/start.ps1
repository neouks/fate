$ErrorActionPreference = 'Stop'
$ProgressPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot

function Test-Node($Executable) {
    if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $false }
    $version = & $Executable -p 'process.versions.node' 2>$null
    if ($LASTEXITCODE -ne 0) { return $false }
    return ([version]$version -ge [version]'22.19.0')
}

try {
    $sourceCheckout = Test-Path -LiteralPath 'npm-preview.mjs'
    $entry = 'serve.mjs'
    $cache = Join-Path $PSScriptRoot '.runtime'
    if ($sourceCheckout) {
        $entry = 'npm-preview.mjs'
        $cache = Join-Path $PSScriptRoot '..\..\artifacts\mock-preview\runtime'
        if ($args.Count -eq 0 -or $args[0].StartsWith('--')) { $args = @('preview') + $args }
    }

    $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
    $hasNpm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not (Test-Node $node) -or ($sourceCheckout -and -not $hasNpm)) {
        $architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        $arch = switch ($architecture) {
            'AMD64' { 'x64' }
            'ARM64' { 'arm64' }
            default { throw "Unsupported Windows architecture: $architecture" }
        }
        $assets = if ($sourceCheckout) { '..' } else { '.' }
        $manifest = Join-Path $assets 'node-checksums.txt'
        $match = Select-String -LiteralPath $manifest -Pattern "^([a-f0-9]{64})\s+(node-(v[\d.]+)-win-$arch\.zip)$"
        if (-not $match) { throw 'Missing Node.js archive checksum.' }
        $groups = $match.Matches[0].Groups
        $checksum = $groups[1].Value
        $filename = $groups[2].Value
        $version = $groups[3].Value
        $stem = [IO.Path]::GetFileNameWithoutExtension($filename)
        $destination = Join-Path $cache $stem
        $node = Join-Path $destination 'node.exe'
        if (-not (Test-Node $node)) {
            New-Item -ItemType Directory -Path $cache -Force | Out-Null
            $work = Join-Path $cache ('.download.' + [guid]::NewGuid())
            New-Item -ItemType Directory -Path $work | Out-Null
            try {
                $archive = Join-Path $work $filename
                $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
                $mirrors = @(Get-Content -LiteralPath (Join-Path $assets 'mirrors.txt') |
                    Where-Object { $_ -match '^node\s+' } | ForEach-Object { ($_ -split '\s+')[1] })
                if ($env:FATE_NODE_MIRROR) {
                    $mirrors = @($env:FATE_NODE_MIRROR.Trim().TrimEnd('/')) + $mirrors
                }
                $downloaded = $false
                foreach ($source in ($mirrors | Select-Object -Unique)) {
                    Write-Host "Downloading Node.js $version ($source)..."
                    try {
                        $url = "$($source.TrimEnd('/'))/$version/$filename"
                        if ($curl) {
                            & $curl.Source --fail --show-error --location --connect-timeout 8 --max-time 180 --speed-limit 1024 --speed-time 12 --output $archive $url
                            if ($LASTEXITCODE -ne 0) { throw "Node.js download failed (curl exit code $LASTEXITCODE)." }
                        } else {
                            Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri $url -OutFile $archive
                        }
                        Write-Host 'Verifying the Node.js archive...'
                        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne $checksum) {
                            throw 'Node.js SHA-256 checksum mismatch.'
                        }
                        $downloaded = $true
                        break
                    } catch { Write-Warning $_.Exception.Message }
                }
                if (-not $downloaded) { throw 'Unable to download and verify Node.js.' }
                Write-Host 'Extracting the Node.js archive...'
                Expand-Archive -LiteralPath $archive -DestinationPath $work
                try {
                    [IO.Directory]::Move((Join-Path $work $stem), $destination)
                } catch {
                    if (-not (Test-Node $node)) { throw }
                }
                if (-not (Test-Node $node)) { throw 'The installed Node.js runtime could not start.' }
            } finally {
                Remove-Item -LiteralPath $work -Recurse -Force
            }
        }
        $env:PATH = "$(Split-Path -Parent $node);$env:PATH"
    }

    & $node $entry @args
    exit $LASTEXITCODE
} catch {
    Write-Error $_.Exception.Message -ErrorAction Continue
    exit 1
}
