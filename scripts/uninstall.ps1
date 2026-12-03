param([switch]$NoPath)

$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js 24 or newer is required' }
$version = & $node.Source --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 24) { throw 'Node.js 24 or newer is required' }

$entry = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'uninstall.mjs' }
$stage = $null
$previousBootstrap = $env:AGENT_EVOLVER_BOOTSTRAP
try {
    if (-not $entry -or -not (Test-Path -LiteralPath $entry -PathType Leaf)) {
        $git = Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1
        $tempRoot = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName
        $stage = Join-Path $tempRoot ('agent-evolver-' + [Guid]::NewGuid().ToString('N'))
        [IO.Directory]::CreateDirectory($stage) | Out-Null
        & $git.Source clone --depth 1 -- 'https://github.com/mshuyan-paseo/agent-evolver.git' $stage | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'Could not download the agent-evolver installer' }
        $env:AGENT_EVOLVER_BOOTSTRAP = $stage
        $entry = Join-Path $stage 'scripts/uninstall.mjs'
    }
    & $node.Source $entry @args
    $result = $LASTEXITCODE

} finally {
    $env:AGENT_EVOLVER_BOOTSTRAP = $previousBootstrap
    if ($stage -and (Test-Path -LiteralPath $stage -PathType Container)) {
        $resolved = Get-Item -LiteralPath $stage
        if ($resolved.Parent.FullName -eq $tempRoot -and $resolved.Name -match '^agent-evolver-[a-f0-9]{32}$' -and
            -not ($resolved.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $resolved.FullName -Recurse -Force
        }
    }
}
exit $result
