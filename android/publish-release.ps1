param(
    [switch]$SkipBuild,
    [switch]$NoDeploy,
    [string]$Notes = '',
    [int]$MinVersionCode = 0,
    [string]$ProjectName = 'kadr-app',
    [string]$Branch = 'main',
    [string]$BaseUrl = 'https://kadr-app-a2i.pages.dev',
    [string]$GradleBat = '',
    [string]$WranglerVersion = '4.177.0'
)

# Builds the debug APK (signed with the persistent debug keystore), copies it
# to android-release/kadr.apk, writes android-release/latest.json and deploys
# the folder to the dedicated Cloudflare Pages project (default: kadr-app).
# This script is ASCII-only on purpose (Windows PowerShell 5 reads BOM-less
# scripts as ANSI); the default Russian release notes live in release-notes.txt
# and are read as UTF-8.
# Does NOT touch cloudflare/**, cloudflare-worker/** or the production KADR host.
$ErrorActionPreference = 'Stop'

# Gradle inherits the process environment, which may not contain a token that
# was configured at Windows User scope. Pull it in silently so release builds
# always bake in the TMDB credential without printing it.
if (-not $env:SC_TMDB_TOKEN) {
    $userTmdbToken = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN', 'User')
    if ($userTmdbToken) { $env:SC_TMDB_TOKEN = $userTmdbToken }
}
if (-not $env:SC_TMDB_TOKEN) {
    $machineTmdbToken = [Environment]::GetEnvironmentVariable('SC_TMDB_TOKEN', 'Machine')
    if ($machineTmdbToken) { $env:SC_TMDB_TOKEN = $machineTmdbToken }
}
if (-not $env:SC_TMDB_TOKEN) {
    Write-Warning 'SC_TMDB_TOKEN is not set; this APK will not have built-in TMDB discovery.'
}

$androidDir = $PSScriptRoot
$repoRoot = Split-Path -Parent $androidDir
$releaseDir = Join-Path $repoRoot 'android-release'
$gradleFile = Join-Path $androidDir 'app\build.gradle.kts'
$apkSource = Join-Path $androidDir 'app\build\outputs\apk\debug\app-debug.apk'
$notesFile = Join-Path $androidDir 'release-notes.txt'

$gradleText = Get-Content $gradleFile -Raw
$codeMatch = [regex]::Match($gradleText, 'versionCode\s*=\s*(\d+)')
$nameMatch = [regex]::Match($gradleText, 'versionName\s*=\s*"([^"]+)"')
if (-not $codeMatch.Success -or -not $nameMatch.Success) {
    throw "Could not parse versionCode/versionName from $gradleFile"
}
$versionCode = [int]$codeMatch.Groups[1].Value
$versionName = $nameMatch.Groups[1].Value

if (-not $SkipBuild) {
    if (-not $env:ANDROID_HOME) {
        $sdk = 'D:\Android\Sdk'
        if (Test-Path $sdk) { $env:ANDROID_HOME = $sdk }
    }
    if (-not $env:JAVA_HOME) {
        $jdk = 'C:\Program Files\Eclipse Adoptium\jdk-21.0.2.13-hotspot'
        if (Test-Path $jdk) { $env:JAVA_HOME = $jdk }
    }
    if (-not $GradleBat) {
        $localGradle = 'D:\Android\tools\gradle-8.9\bin\gradle.bat'
        $GradleBat = if (Test-Path $localGradle) { $localGradle } else { 'gradle.bat' }
    }
    Write-Host "==> Gradle: assembleDebug + testDebugUnitTest (versionCode $versionCode, versionName $versionName)"
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & $GradleBat -p $androidDir :app:assembleDebug :app:testDebugUnitTest --no-daemon --console=plain 2>&1 | ForEach-Object { Write-Host $_ }
    $gradleExit = $LASTEXITCODE
    $ErrorActionPreference = $prevErrorAction
    if ($gradleExit -ne 0) { throw "Gradle build failed (exit $gradleExit)" }
}

if (-not (Test-Path $apkSource)) { throw "APK not found: $apkSource" }
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
$apkDest = Join-Path $releaseDir 'kadr.apk'
Copy-Item $apkSource $apkDest -Force
$apkItem = Get-Item $apkDest
$sha256 = (Get-FileHash -Algorithm SHA256 -Path $apkDest).Hash.ToLowerInvariant()

$pagesLimit = 25 * 1024 * 1024
if ($apkItem.Length -gt $pagesLimit) {
    Write-Warning ("APK is {0:N2} MiB, above the Cloudflare Pages 25 MiB per-file limit; use R2 or split ABIs." -f ($apkItem.Length / 1MB))
}

if (-not $Notes) {
    if (Test-Path $notesFile) {
        $Notes = [System.IO.File]::ReadAllText($notesFile, [System.Text.Encoding]::UTF8).Trim()
    } else {
        $Notes = 'KADR on-device host and self-update.'
    }
}

$manifest = [ordered]@{
    versionCode    = $versionCode
    versionName    = $versionName
    apkUrl         = "$($BaseUrl.TrimEnd('/'))/kadr.apk"
    sha256         = $sha256
    minVersionCode = $MinVersionCode
    notes          = $Notes
}
$json = $manifest | ConvertTo-Json -Depth 4
$manifestPath = Join-Path $releaseDir 'latest.json'
[System.IO.File]::WriteAllText($manifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ("Release folder: {0}" -f $releaseDir)
Write-Host ("  kadr.apk    {0:N2} MiB  sha256={1}" -f ($apkItem.Length / 1MB), $sha256)
Write-Host ("  latest.json versionCode={0} versionName={1} apkUrl={2}" -f $versionCode, $versionName, $manifest.apkUrl)

if ($NoDeploy) {
    Write-Host 'NoDeploy set: skipping Cloudflare Pages deploy.'
    exit 0
}

if (-not $env:WRANGLER_HIDE_BANNER) { $env:WRANGLER_HIDE_BANNER = 'true' }
if (-not $env:NO_COLOR) { $env:NO_COLOR = '1' }
$wrangler = "wrangler@$WranglerVersion"
Write-Host "==> Deploying $releaseDir to Cloudflare Pages project '$ProjectName' (branch $Branch)"
Push-Location $repoRoot
try {
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $output = & npx --yes $wrangler pages deploy $releaseDir --project-name $ProjectName --branch $Branch --commit-dirty=true 2>&1 | Out-String
    $deployExit = $LASTEXITCODE
    $ErrorActionPreference = $prevErrorAction
} finally {
    Pop-Location
}
Write-Host ($output.Trim())
if ($deployExit -ne 0) {
    throw "Cloudflare Pages deploy failed (exit $deployExit). If the project does not exist yet, create it once: npx --yes $wrangler pages project create $ProjectName --production-branch $Branch"
}
Write-Host 'Deploy finished.'
