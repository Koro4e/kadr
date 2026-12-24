[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 8788,

    [string]$MediaPath,

    [string]$DbPath,

    [switch]$NoBrowser,

    [switch]$NoBuild,

    [ValidateRange(5, 300)]
    [int]$StartupTimeoutSeconds = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail-Launch {
    param([string]$Message)
    Write-Host ("ERROR: " + $Message) -ForegroundColor Red
    exit 1
}

function Test-LoopbackPortInUse {
    param([int]$PortToCheck)
    $client = $null
    try {
        $client = [System.Net.Sockets.TcpClient]::new()
        $pending = $client.BeginConnect('127.0.0.1', $PortToCheck, $null, $null)
        if ($pending.AsyncWaitHandle.WaitOne(300) -and $client.Connected) {
            return $true
        }
    } catch {
    } finally {
        if ($null -ne $client) {
            $client.Close()
        }
    }
    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $PortToCheck)
        $listener.Start()
        return $false
    } catch {
        return $true
    } finally {
        if ($null -ne $listener) {
            try { $listener.Stop() } catch { }
        }
    }
}

function Test-BackendOutdated {
    $exeTime = (Get-Item -LiteralPath $ScExe).LastWriteTimeUtc
    $inputs = @()
    foreach ($name in @('Cargo.toml', 'Cargo.lock')) {
        $candidate = Join-Path $Root $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $inputs += Get-Item -LiteralPath $candidate
        }
    }
    $cratesDir = Join-Path $Root 'crates'
    if (Test-Path -LiteralPath $cratesDir -PathType Container) {
        $inputs += @(Get-ChildItem -LiteralPath $cratesDir -Recurse -File -ErrorAction Stop | Where-Object { $_.Extension -eq '.rs' -or $_.Extension -eq '.toml' })
    }
    foreach ($item in $inputs) {
        if ($null -ne $item -and $item.LastWriteTimeUtc -gt $exeTime) {
            return $true
        }
    }
    return $false
}

function Test-UiOutdated {
    if (-not (Test-Path -LiteralPath $UiFile -PathType Leaf)) {
        return $true
    }
    $distTime = (Get-Item -LiteralPath $UiFile).LastWriteTimeUtc
    $inputs = @()
    foreach ($name in @('index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json')) {
        $candidate = Join-Path $UiDir $name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $inputs += Get-Item -LiteralPath $candidate
        }
    }
    foreach ($dirName in @('src', 'public')) {
        $dir = Join-Path $UiDir $dirName
        if (Test-Path -LiteralPath $dir -PathType Container) {
            $inputs += @(Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction Stop)
        }
    }
    foreach ($item in $inputs) {
        if ($null -ne $item -and $item.LastWriteTimeUtc -gt $distTime) {
            return $true
        }
    }
    return $false
}

function Build-Backend {
    $cargo = Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $cargo) {
        Fail-Launch "cargo was not found on PATH. Install the Rust toolchain (cargo 1.80+) or build manually: cargo build -p sc-cli"
    }
    Write-Host "Building backend: cargo build -p sc-cli"
    $exitCode = 0
    try {
        & $cargo.Source build -p sc-cli
        $exitCode = $LASTEXITCODE
    } catch {
        Fail-Launch ("cargo build -p sc-cli could not run: " + $_.Exception.Message)
    }
    if ($exitCode -ne 0) {
        Fail-Launch ("cargo build -p sc-cli failed (exit code " + $exitCode + ").")
    }
    if (-not (Test-Path -LiteralPath $ScExe -PathType Leaf)) {
        Fail-Launch ("Cargo finished but the backend binary was not found at " + $ScExe + ".")
    }
}

function Build-Ui {
    $uiPackage = Join-Path $UiDir 'package.json'
    $nodeModules = Join-Path $UiDir 'node_modules'
    if (-not (Test-Path -LiteralPath $uiPackage -PathType Leaf)) {
        Fail-Launch ("UI sources were not found at " + $UiDir + ". Run this script from a complete repository checkout.")
    }
    if (-not (Test-Path -LiteralPath $nodeModules -PathType Container)) {
        Fail-Launch ("UI dependencies are not installed. Run 'npm ci' in " + $UiDir + ", then run this script again.")
    }
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $npm) {
        $npm = Get-Command npm -CommandType Application -ErrorAction SilentlyContinue
    }
    if ($null -eq $npm) {
        Fail-Launch "npm was not found on PATH. Install Node.js with npm or build the UI manually in ui: npm run build"
    }
    Write-Host "Building UI: npm run build (in ui)"
    $exitCode = 0
    try {
        Push-Location -LiteralPath $UiDir
        try {
            & $npm.Source run build
            $exitCode = $LASTEXITCODE
        } finally {
            Pop-Location
        }
    } catch {
        Fail-Launch ("npm run build could not run: " + $_.Exception.Message)
    }
    if ($exitCode -ne 0) {
        Fail-Launch ("UI build failed (npm exit code " + $exitCode + ").")
    }
    if (-not (Test-Path -LiteralPath $UiFile -PathType Leaf)) {
        Fail-Launch ("UI build finished but the bundle was not found at " + $UiFile + ".")
    }
}

function Invoke-LocalJson {
    param(
        [Parameter(Mandatory = $true)][string]$Method,
        [Parameter(Mandatory = $true)][string]$Uri,
        [string]$Body,
        [int]$TimeoutSec = 3
    )
    $request = @{
        Method = $Method
        Uri = $Uri
        TimeoutSec = $TimeoutSec
        ErrorAction = 'Stop'
    }
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        $request['UseBasicParsing'] = $true
    }
    if ($PSBoundParameters.ContainsKey('Body')) {
        $request['ContentType'] = 'application/json; charset=utf-8'
        $request['Body'] = [System.Text.Encoding]::UTF8.GetBytes($Body)
    }
    return Invoke-RestMethod @request
}

function Wait-ForHealth {
    param(
        [string]$HealthUri,
        [int]$TimeoutSeconds,
        [System.Diagnostics.Process]$Process
    )
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($Process.HasExited) {
            return $null
        }
        try {
            $health = Invoke-LocalJson -Method 'Get' -Uri $HealthUri -TimeoutSec 2
            if ($null -ne $health -and $health.ok -eq $true) {
                return $health
            }
        } catch {
        }
        Start-Sleep -Milliseconds 200
    }
    return $null
}

function Get-LogTail {
    param(
        [string]$Path,
        [int]$Lines = 15
    )
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        $content = @(Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction SilentlyContinue)
        if ($content.Count -gt 0) {
            return ($content -join [Environment]::NewLine)
        }
    }
    return ''
}

function Stop-OwnedProcess {
    param([System.Diagnostics.Process]$Process)
    if ($null -eq $Process) {
        return
    }
    try {
        if (-not $Process.HasExited) {
            Stop-Process -Id $Process.Id -Force -ErrorAction Stop
            $Process.WaitForExit(5000) | Out-Null
        }
    } catch {
    }
}

function ConvertTo-CmdArgument {
    param([string]$Value)
    return '"' + $Value + '"'
}

function Find-OwnedServer {
    param(
        [Parameter(Mandatory = $true)][System.Diagnostics.Process]$Wrapper,
        [Parameter(Mandatory = $true)][string]$ExePath,
        [Parameter(Mandatory = $true)][int]$ExpectedPort
    )
    try {
        $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId = " + $Wrapper.Id) -ErrorAction Stop)
    } catch {
        $children = @()
    }
    foreach ($child in $children) {
        if ($child.Name -ine 'sc.exe') {
            continue
        }
        $childCommand = [string]$child.CommandLine
        if ($childCommand -notmatch ('--port\s+' + $ExpectedPort + '(\s|$)')) {
            continue
        }
        if ($childCommand -notmatch '--db\s') {
            continue
        }
        $childProcess = Get-Process -Id ([int]$child.ProcessId) -ErrorAction SilentlyContinue
        if ($null -eq $childProcess) {
            continue
        }
        $childPath = $null
        try { $childPath = $childProcess.Path } catch { }
        if ($null -ne $childPath -and $childPath -ieq $ExePath) {
            return $childProcess
        }
    }
    try {
        $listener = Get-NetTCPConnection -State Listen -LocalPort $ExpectedPort -ErrorAction Stop | Select-Object -First 1
    } catch {
        $listener = $null
    }
    if ($null -eq $listener) {
        return $null
    }
    $listenerProcess = Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue
    if ($null -eq $listenerProcess) {
        return $null
    }
    $listenerPath = $null
    try { $listenerPath = $listenerProcess.Path } catch { }
    if ($null -eq $listenerPath -or $listenerPath -ine $ExePath) {
        return $null
    }
    try {
        $listenerInfo = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $listenerProcess.Id) -ErrorAction Stop
    } catch {
        return $null
    }
    $listenerCommand = [string]$listenerInfo.CommandLine
    if ($listenerCommand -notmatch ('--port\s+' + $ExpectedPort + '(\s|$)')) {
        return $null
    }
    if ($listenerCommand -notmatch '--db\s') {
        return $null
    }
    return $listenerProcess
}

$Root = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($Root)) {
    $Root = Split-Path -Parent $MyInvocation.MyCommand.Path
}
Set-Location -LiteralPath $Root

$ScExe = Join-Path $Root 'target\debug\sc.exe'
$UiDir = Join-Path $Root 'ui'
$UiFile = Join-Path $UiDir 'dist\index.html'

if ([string]::IsNullOrWhiteSpace($DbPath)) {
    $rawDb = Join-Path $Root 'data\superpupercinema.db'
} elseif ([System.IO.Path]::IsPathRooted($DbPath)) {
    $rawDb = $DbPath
} else {
    $rawDb = Join-Path $Root $DbPath
}
try {
    $DbFile = [System.IO.Path]::GetFullPath($rawDb)
} catch {
    Fail-Launch ("-DbPath is not a valid path: " + $_.Exception.Message)
}
if (Test-Path -LiteralPath $DbFile -PathType Container) {
    Fail-Launch ("-DbPath points to a folder, not a database file: " + $DbFile)
}

$MediaFull = $null
if ($PSBoundParameters.ContainsKey('MediaPath')) {
    if ([string]::IsNullOrWhiteSpace($MediaPath)) {
        Fail-Launch "-MediaPath is empty. Pass the path of an existing media folder."
    }
    try {
        $mediaItem = Get-Item -LiteralPath $MediaPath -Force -ErrorAction Stop
    } catch {
        Fail-Launch ("Media folder not found: " + $MediaPath)
    }
    if (-not $mediaItem.PSIsContainer) {
        Fail-Launch ("-MediaPath must be a folder, not a file: " + $mediaItem.FullName)
    }
    $MediaFull = $mediaItem.FullName
}

if (Test-LoopbackPortInUse -PortToCheck $Port) {
    Fail-Launch ("Port " + $Port + " on 127.0.0.1 is already in use. Nothing was stopped. Choose another port, for example: .\run.ps1 -Port " + ($Port + 1))
}

$backendExists = Test-Path -LiteralPath $ScExe -PathType Leaf
if (-not $backendExists) {
    if ($NoBuild) {
        Fail-Launch ("Backend binary was not found at " + $ScExe + ". Run 'cargo build -p sc-cli' or omit -NoBuild.")
    }
    Build-Backend
} elseif (Test-BackendOutdated) {
    if ($NoBuild) {
        Write-Host ("WARN: " + $ScExe + " is older than backend sources; using it because -NoBuild was specified.") -ForegroundColor Yellow
    } else {
        Build-Backend
    }
}

if (-not (Test-Path -LiteralPath $UiFile -PathType Leaf)) {
    if ($NoBuild) {
        Fail-Launch ("UI bundle was not found at " + $UiFile + ". Run 'npm ci' and 'npm run build' in " + $UiDir + ", or omit -NoBuild.")
    }
    Build-Ui
} elseif (Test-UiOutdated) {
    if ($NoBuild) {
        Write-Host ("WARN: " + $UiFile + " is older than UI sources; using it because -NoBuild was specified.") -ForegroundColor Yellow
    } else {
        Build-Ui
    }
}

if (-not (Test-Path -LiteralPath $ScExe -PathType Leaf)) {
    Fail-Launch ("Backend binary is still missing at " + $ScExe + ".")
}
if (-not (Test-Path -LiteralPath $UiFile -PathType Leaf)) {
    Fail-Launch ("UI bundle is still missing at " + $UiFile + ".")
}

$dataDir = Split-Path -Parent $DbFile
if (-not (Test-Path -LiteralPath $dataDir -PathType Container)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}

if (Test-LoopbackPortInUse -PortToCheck $Port) {
    Fail-Launch ("Port " + $Port + " on 127.0.0.1 became busy before startup. Nothing was stopped. Choose another port, for example: .\run.ps1 -Port " + ($Port + 1))
}

# v9: телефонный пульт включён по умолчанию (порт 8790, LAN). Отключить: $env:SC_REMOTE_ENABLED='0'.
if ([string]::IsNullOrWhiteSpace($env:SC_REMOTE_ENABLED)) { $env:SC_REMOTE_ENABLED = '1' }
if ([string]::IsNullOrWhiteSpace($env:SC_REMOTE_PORT)) { $env:SC_REMOTE_PORT = '8790' }
if ([string]::IsNullOrWhiteSpace($env:SC_REMOTE_BIND)) { $env:SC_REMOTE_BIND = '0.0.0.0' }
# v9: TMDB-ключ берём из пользовательской/системной переменной, если он не задан в сессии.
if ([string]::IsNullOrWhiteSpace($env:SC_TMDB_TOKEN) -and [string]::IsNullOrWhiteSpace($env:SC_TMDB_KEY)) {
    $tmdbUser = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','User')
    if ([string]::IsNullOrWhiteSpace($tmdbUser)) { $tmdbUser = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN','Machine') }
    if (-not [string]::IsNullOrWhiteSpace($tmdbUser)) { $env:SC_TMDB_TOKEN = $tmdbUser }
}
$logStamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$logBase = Join-Path ([System.IO.Path]::GetTempPath()) ("superpupercinema-run-" + $Port + "-" + $logStamp)
$stdoutLog = $logBase + '.out.log'
$stderrLog = $logBase + '.err.log'

$serverArgs = 'serve --port {0} --db {1} --ui {2}' -f $Port, (ConvertTo-CmdArgument $DbFile), (ConvertTo-CmdArgument $UiFile)
$serverCommand = (ConvertTo-CmdArgument $ScExe) + ' ' + $serverArgs
$cmdLine = '/d /s /c "' + $serverCommand + ' >>' + (ConvertTo-CmdArgument $stdoutLog) + ' 2>>' + (ConvertTo-CmdArgument $stderrLog) + '"'
$comspec = $env:ComSpec
if ([string]::IsNullOrWhiteSpace($comspec)) {
    $comspec = Join-Path $env:SystemRoot 'System32\cmd.exe'
}
$wrapper = $null
try {
    $wrapper = Start-Process -FilePath $comspec -ArgumentList $cmdLine -WorkingDirectory $Root -WindowStyle Hidden -PassThru -ErrorAction Stop
} catch {
    Fail-Launch ("Could not start the server launcher process: " + $_.Exception.Message)
}
if ($null -eq $wrapper) {
    Fail-Launch "Could not start the server launcher process."
}

$healthUri = 'http://127.0.0.1:' + $Port + '/api/health'
$health = Wait-ForHealth -HealthUri $healthUri -TimeoutSeconds $StartupTimeoutSeconds -Process $wrapper
$server = $null
if ($null -eq $health) {
    $wrapperExited = $wrapper.HasExited
    $lateServer = $null
    for ($attempt = 0; $attempt -lt 5 -and $null -eq $lateServer; $attempt++) {
        $lateServer = Find-OwnedServer -Wrapper $wrapper -ExePath $ScExe -ExpectedPort $Port
        if ($null -eq $lateServer) {
            Start-Sleep -Milliseconds 100
        }
    }
    if ($null -ne $lateServer) {
        Stop-OwnedProcess -Process $lateServer
    }
    if (-not $wrapperExited) {
        Stop-OwnedProcess -Process $wrapper
    }
    $details = ''
    $outTail = Get-LogTail -Path $stdoutLog
    $errTail = Get-LogTail -Path $stderrLog
    if ($outTail.Length -gt 0) {
        $details += "`n--- server stdout ---`n" + $outTail
    }
    if ($errTail.Length -gt 0) {
        $details += "`n--- server stderr ---`n" + $errTail
    }
    if ($wrapperExited) {
        $exitCode = ''
        try { $exitCode = ' (exit code ' + $wrapper.ExitCode + ')' } catch { }
        Fail-Launch ("Server exited before becoming ready" + $exitCode + ". Logs: " + $stdoutLog + ", " + $stderrLog + $details)
    }
    $stoppedNote = ''
    if ($null -ne $lateServer) {
        $stoppedNote = " Server process PID " + $lateServer.Id + " was stopped."
    }
    Fail-Launch ("Server did not answer " + $healthUri + " within " + $StartupTimeoutSeconds + " seconds." + $stoppedNote + " Logs: " + $stdoutLog + ", " + $stderrLog + $details)
}
for ($attempt = 0; $attempt -lt 30 -and $null -eq $server; $attempt++) {
    $server = Find-OwnedServer -Wrapper $wrapper -ExePath $ScExe -ExpectedPort $Port
    if ($null -eq $server) {
        Start-Sleep -Milliseconds 100
    }
}
if ($null -eq $server) {
    Stop-OwnedProcess -Process $wrapper
    Fail-Launch ("Server answered " + $healthUri + " but its process could not be identified, so it was not stopped automatically. Check port " + $Port + " and these logs: " + $stdoutLog + ", " + $stderrLog)
}

$url = 'http://127.0.0.1:' + $Port + '/'
Write-Host ""
Write-Host "Superpuper Cinema is running."
Write-Host ("  URL:      " + $url)
Write-Host ("  PID:      " + $server.Id)
Write-Host ("  Database: " + $DbFile)
Write-Host ("  UI:       " + $UiFile)
Write-Host ("  Logs:     " + $stdoutLog)
Write-Host ("            " + $stderrLog)

if ($null -ne $MediaFull) {
    Write-Host ("Scanning folder: " + $MediaFull)
    $scanUri = 'http://127.0.0.1:' + $Port + '/api/library/scan'
    $scanBody = @{ path = $MediaFull } | ConvertTo-Json -Compress
    try {
        $scan = Invoke-LocalJson -Method 'Post' -Uri $scanUri -Body $scanBody -TimeoutSec 300
    } catch {
        $detail = $_.Exception.Message
        try {
            if ($null -ne $_.ErrorDetails -and -not [string]::IsNullOrWhiteSpace($_.ErrorDetails.Message)) {
                $raw = $_.ErrorDetails.Message
                try {
                    $parsed = $raw | ConvertFrom-Json
                    if ($null -ne $parsed -and $null -ne $parsed.PSObject.Properties['error']) {
                        $detail = [string]$parsed.error
                    } else {
                        $detail = $raw
                    }
                } catch {
                    $detail = $raw
                }
            }
        } catch { }
        Stop-OwnedProcess -Process $server
        Fail-Launch ("Folder scan failed for '" + $MediaFull + "': " + $detail + " The server process started by this script (PID " + $server.Id + ") was stopped. Logs: " + $stdoutLog + ", " + $stderrLog)
    }
    Write-Host ("Scan result: " + $scan.scanned_files + " supported video file(s), " + $scan.imported_titles + " title(s), " + $scan.imported_episodes + " episode(s), " + $scan.linked_files + " linked file(s); catalog total: " + $scan.catalog_total + ".")
    if ($scan.scanned_files -eq 0) {
        Write-Host "WARN: No supported video files were found in the folder; the catalog was not changed." -ForegroundColor Yellow
    }
}

if ($NoBrowser) {
    Write-Host ("Browser was not opened (-NoBrowser). Open " + $url + " manually.")
} else {
    try {
        Start-Process $url
    } catch {
        Write-Host ("WARN: Could not open the default browser: " + $_.Exception.Message + " Open " + $url + " manually.") -ForegroundColor Yellow
    }
}
Write-Host ("Server PID " + $server.Id + " is running in the background. Stop it with: Stop-Process -Id " + $server.Id)
exit 0
