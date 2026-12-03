param([switch]$NoPath)

$ErrorActionPreference = 'Stop'
$node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $node) { throw 'Node.js 24 or newer is required' }
$version = & $node.Source --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v([0-9]+)\.' -or [int]$Matches[1] -lt 24) { throw 'Node.js 24 or newer is required' }

$entry = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'install.mjs' }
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
        $entry = Join-Path $stage 'scripts/install.mjs'
    }
    & $node.Source $entry @args
    $result = $LASTEXITCODE
    if ($result -eq 0 -and -not $NoPath -and -not (Test-Path Env:AGENT_EVOLVER_TEST_HOME) -and
        '--no-shim' -notin $args -and '--help' -notin $args -and '-h' -notin $args) {
        $localData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
        $bin = Join-Path $localData 'agent-evolver\bin'
        $shim = Join-Path $bin 'agent-evolver.cmd'
        if ((Test-Path -LiteralPath $shim -PathType Leaf) -and
            ((Get-Content -LiteralPath $shim -TotalCount 2)[1] -eq 'rem agent-evolver-managed-shim')) {
            $currentPath = [Environment]::GetEnvironmentVariable('Path', 'User')
            $entries = @($currentPath -split ';' | ForEach-Object { $_.Trim().Trim('"').TrimEnd('\', '/') })
            if ($bin -notin $entries) {
                $updated = if ($currentPath) { $currentPath.TrimEnd(';') + ';' + $bin } else { $bin }
                [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
            }
        }
    }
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
