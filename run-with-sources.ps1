# run-with-sources.ps1 - запуск KADR вместе с локальным резолвером источников.
#
# Что делает:
#   1. Поднимает ua_resolver.py (порт 8790) - HTML->HLS для украинских CDN.
#   2. Запускает sc.exe с SC_SOURCES_DEV_LOOPBACK=1 и SC_PLUGINS_DIR.
#      Без них манифесты с http://127.0.0.1 отбрасываются при разборе
#      ("plain http to loopback is allowed only in dev mode"), и провайдеров
#      оказывается ноль.
#
# Переменные передаются через ProcessStartInfo.EnvironmentVariables, а не через
# "cmd /c set ... &&" - cmd дописывает пробел в значение ("1 "), и флаг
# перестаёт распознаваться.

[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int]$Port = 8788,
    [ValidateRange(1, 65535)][int]$ResolverPort = 8790,
    [string]$DbPath,
    [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Root)) {
    $Root = Split-Path -Parent $MyInvocation.MyCommand.Path
}

function Find-FirstFile {
    param([string[]]$Paths)
    foreach ($p in $Paths) {
        if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
    }
    return $null
}

$Resolver = Find-FirstFile @(
    (Join-Path $Root 'tools\ua_resolver.py'),
    (Join-Path $Root 'ua_resolver.py'),
    'D:\AI-Workspace\.subagents\lampac-bridge\ua_resolver.py'
)

# DSH подсовывает и NO_PROXY, и no_proxy: Start-Process падает на дубле ключа.
foreach ($n in 'HTTP_PROXY','http_proxy','HTTPS_PROXY','https_proxy','NO_PROXY','no_proxy','ALL_PROXY','all_proxy') {
    [System.Environment]::SetEnvironmentVariable($n, $null, 'Process')
}

function Test-PortBusy {
    param([int]$PortToCheck)
    $client = $null
    try {
        $client = [System.Net.Sockets.TcpClient]::new()
        $pending = $client.BeginConnect('127.0.0.1', $PortToCheck, $null, $null)
        if ($pending.AsyncWaitHandle.WaitOne(300) -and $client.Connected) { return $true }
    } catch {
    } finally {
        if ($null -ne $client) { $client.Close() }
    }
    return $false
}

# --- 1. резолвер ------------------------------------------------------------
if ($null -eq $Resolver) {
    Write-Host "WARN: ua_resolver.py not found; UA plugins will answer 'not_configured'." -ForegroundColor Yellow
} elseif (Test-PortBusy -PortToCheck $ResolverPort) {
    Write-Host ("Resolver already listening on " + $ResolverPort + ".") -ForegroundColor DarkGray
} else {
    $pyCmd = @(Get-Command python -CommandType Application -ErrorAction SilentlyContinue) | Select-Object -First 1
    if ($null -eq $pyCmd) {
        Write-Host "WARN: python not found; UA plugins will answer 'not_configured'." -ForegroundColor Yellow
    } else {
        $pyPsi = New-Object System.Diagnostics.ProcessStartInfo
        $pyPsi.FileName = $pyCmd.Source
        $pyPsi.Arguments = '"' + $Resolver + '" --port ' + $ResolverPort + ' --host 127.0.0.1'
        $pyPsi.WorkingDirectory = Split-Path -Parent $Resolver
        $pyPsi.UseShellExecute = $false
        $pyPsi.CreateNoWindow = $true
        $pyPsi.RedirectStandardOutput = $true
        $pyPsi.RedirectStandardError = $true
        # Collaps: резолверу TMDB-токен нужен для маппинга названий в ID. Тот же
        # поиск, что и для sc.exe ниже (env -> User -> Machine); значение не печатаем.
        $pyTmdb = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','Process')
        if ([string]::IsNullOrWhiteSpace($pyTmdb)) { $pyTmdb = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','User') }
        if ([string]::IsNullOrWhiteSpace($pyTmdb)) { $pyTmdb = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','Machine') }
        if (-not [string]::IsNullOrWhiteSpace($pyTmdb)) { $pyPsi.EnvironmentVariables['SC_TMDB_TOKEN'] = $pyTmdb }
        $pyProc = [System.Diagnostics.Process]::Start($pyPsi)
        Start-Sleep -Seconds 3
        if ($pyProc.HasExited) {
            Write-Host ("WARN: resolver exited (code " + $pyProc.ExitCode + ").") -ForegroundColor Yellow
        } else {
            Write-Host ("Resolver PID " + $pyProc.Id + " on http://127.0.0.1:" + $ResolverPort)
            Write-Host ("  stop: Stop-Process -Id " + $pyProc.Id)
        }
    }
}

# --- 2. сборка --------------------------------------------------------------
$exe = Join-Path $Root 'target\debug\sc.exe'
if (-not $NoBuild) {
    Write-Host "Собираю sc.exe..."
    & cargo build -p sc-cli --manifest-path (Join-Path $Root 'Cargo.toml')
}
if (-not (Test-Path -LiteralPath $exe)) {
    throw "sc.exe не найден: $exe (соберите без -NoBuild)"
}

# --- 3. сервер с переменными в ОДНОМ процессе -------------------------------
$db = if ($DbPath) { $DbPath } else { Join-Path $Root 'data\superpupercinema.db' }
$ui = Join-Path $Root 'ui\dist\index.html'
$plugins = Join-Path $Root 'plugins'

$srvPsi = New-Object System.Diagnostics.ProcessStartInfo
$srvPsi.FileName = $exe
$srvPsi.Arguments = 'serve --port ' + $Port + ' --db "' + $db + '"'
if (Test-Path -LiteralPath $ui) { $srvPsi.Arguments += ' --ui "' + $ui + '"' }
$srvPsi.WorkingDirectory = $Root
$srvPsi.UseShellExecute = $false
$srvPsi.RedirectStandardOutput = $false
$srvPsi.RedirectStandardError = $false
$srvPsi.EnvironmentVariables['SC_SOURCES_DEV_LOOPBACK'] = '1'
$srvPsi.EnvironmentVariables['SC_PLUGINS_DIR'] = $plugins
# v9: пульт и TMDB по умолчанию.
if ($null -eq $srvPsi.EnvironmentVariables['SC_REMOTE_ENABLED']) { $srvPsi.EnvironmentVariables['SC_REMOTE_ENABLED'] = '1' }
if ($null -eq $srvPsi.EnvironmentVariables['SC_REMOTE_PORT']) { $srvPsi.EnvironmentVariables['SC_REMOTE_PORT'] = '8790' }
if ($null -eq $srvPsi.EnvironmentVariables['SC_REMOTE_BIND']) { $srvPsi.EnvironmentVariables['SC_REMOTE_BIND'] = '0.0.0.0' }
if ($null -eq $srvPsi.EnvironmentVariables['SC_TMDB_TOKEN']) {
    $tmdbUser = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','User')
    if ([string]::IsNullOrWhiteSpace($tmdbUser)) { $tmdbUser = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','Machine') }
    if (-not [string]::IsNullOrWhiteSpace($tmdbUser)) { $srvPsi.EnvironmentVariables['SC_TMDB_TOKEN'] = $tmdbUser }
}

Write-Host ("GUI: http://127.0.0.1:" + $Port)
Write-Host ("SC_PLUGINS_DIR=" + $plugins)
Write-Host "SC_SOURCES_DEV_LOOPBACK=1"
Write-Host "Ctrl+C останавливает сервер."

$srv = [System.Diagnostics.Process]::Start($srvPsi)
$srv.WaitForExit()
