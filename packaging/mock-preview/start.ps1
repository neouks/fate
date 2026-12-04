$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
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
        $manifest = if ($sourceCheckout) { '..\node-checksums.txt' } else { 'node-checksums.txt' }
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
                $mirror = if ($env:FATE_NODE_MIRROR) { $env:FATE_NODE_MIRROR } else { 'https://npmmirror.com/mirrors/node' }
                $downloaded = $false
                foreach ($source in @($mirror, 'https://nodejs.org/dist')) {
                    Write-Host "Downloading Node.js $version ($source)..."
                    try {
                        Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri "$($source.TrimEnd('/'))/$version/$filename" -OutFile $archive
                        if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne $checksum) {
                            throw 'Node.js SHA-256 checksum mismatch.'
                        }
                        $downloaded = $true
                        break
                    } catch { Write-Warning $_.Exception.Message }
                }
                if (-not $downloaded) { throw 'Unable to download and verify Node.js.' }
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
