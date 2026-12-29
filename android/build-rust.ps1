param(
    [ValidateSet('arm64-v8a', 'x86_64')]
    [string[]]$Abis = @('arm64-v8a', 'x86_64'),
    [string]$Ndk = '',
    [string]$NdkVersion = '27.2.12479018',
    [int]$ApiLevel = 26,
    [switch]$RequireResolver
)

# Cross-compiles the KADR Rust host (`sc serve`) for Android and copies the
# result into app/src/main/jniLibs/<abi>/libsc.so. The APK executes the
# extracted native library directly as a PIE binary (see LocalServer.kt).
# Also cross-compiles `ua-resolver` (crates/ua-resolver, optional) into
# jniLibs/<abi>/libua_resolver.so when that crate exists.
$ErrorActionPreference = 'Stop'

$androidDir = $PSScriptRoot
$repoRoot = Split-Path -Parent $androidDir
$jniRoot = Join-Path $androidDir 'app\src\main\jniLibs'

if (-not $Ndk) {
    $sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } elseif ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { 'D:\Android\Sdk' }
    $candidate = Join-Path $sdk "ndk\$NdkVersion"
    if (Test-Path $candidate) {
        $Ndk = $candidate
    } else {
        $found = Get-ChildItem (Join-Path $sdk 'ndk') -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
        if ($found) { $Ndk = $found.FullName }
    }
}
if (-not $Ndk -or -not (Test-Path $Ndk)) {
    throw "Android NDK not found. Install it with: sdkmanager `"ndk;$NdkVersion`" or pass -Ndk <path>."
}

$toolchain = Join-Path $Ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin'
if (-not (Test-Path $toolchain)) {
    throw "NDK LLVM toolchain not found at $toolchain"
}

$targets = @{
    'arm64-v8a' = @{ Triple = 'aarch64-linux-android'; Prefix = 'aarch64-linux-android' }
    'x86_64'    = @{ Triple = 'x86_64-linux-android';  Prefix = 'x86_64-linux-android' }
}

foreach ($abi in $Abis) {
    $spec = $targets[$abi]
    $triple = $spec.Triple
    $clang = Join-Path $toolchain ("{0}{1}-clang.cmd" -f $spec.Prefix, $ApiLevel)
    $llvmAr = Join-Path $toolchain 'llvm-ar.exe'
    if (-not (Test-Path $clang)) { throw "Compiler wrapper not found: $clang" }

    $envKey = $triple.ToUpperInvariant().Replace('-', '_')
    Set-Item -Path "Env:CC_$($triple.Replace('-', '_'))" -Value $clang
    Set-Item -Path "Env:AR_$($triple.Replace('-', '_'))" -Value $llvmAr
    Set-Item -Path "Env:CARGO_TARGET_${envKey}_LINKER" -Value $clang
    # 16 KB ELF segment alignment: required for Android 15+ devices with 16 KB pages.
    Set-Item -Path "Env:CARGO_TARGET_${envKey}_RUSTFLAGS" -Value '-C link-arg=-Wl,-z,max-page-size=16384'

    # Size-optimised, stripped release build without touching the Windows profiles.
    $env:CARGO_PROFILE_RELEASE_OPT_LEVEL = 's'
    $env:CARGO_PROFILE_RELEASE_LTO = 'thin'
    $env:CARGO_PROFILE_RELEASE_STRIP = 'symbols'
    $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = '1'

    Write-Host "==> cargo build -p sc-cli --release --target $triple"
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & cargo build -p sc-cli --release --manifest-path (Join-Path $repoRoot 'Cargo.toml') --target $triple
    $cargoExit = $LASTEXITCODE
    $ErrorActionPreference = $prevErrorAction
    if ($cargoExit -ne 0) { throw "cargo build failed for $triple (exit $cargoExit)" }

    $built = Join-Path $repoRoot "target\$triple\release\sc"
    if (-not (Test-Path $built)) { throw "Built binary not found: $built" }
    $destDir = Join-Path $jniRoot $abi
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    $dest = Join-Path $destDir 'libsc.so'
    Copy-Item $built $dest -Force
    $size = (Get-Item $dest).Length
    Write-Host ("    -> {0} ({1:N1} MB)" -f $dest, ($size / 1MB))

    # Optional bundled resolver (`ua-resolver`, crates/ua-resolver): packaged
    # as jniLibs/<abi>/libua_resolver.so and started by the app on
    # 127.0.0.1:8790. When the crate is absent the build continues without it
    # (unless -RequireResolver is given); plugins that need 8790 then report
    # unavailable on the phone.
    $resolverManifest = Join-Path $repoRoot 'crates\ua-resolver\Cargo.toml'
    $resolverDest = Join-Path $destDir 'libua_resolver.so'
    if (Test-Path $resolverManifest) {
        Write-Host "==> cargo build -p ua-resolver --release --target $triple"
        $prevErrorAction = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & cargo build -p ua-resolver --release --manifest-path (Join-Path $repoRoot 'Cargo.toml') --target $triple
        $resolverExit = $LASTEXITCODE
        if ($resolverExit -ne 0) {
            & cargo build --release --manifest-path $resolverManifest --target $triple
            $resolverExit = $LASTEXITCODE
        }
        $ErrorActionPreference = $prevErrorAction
        if ($resolverExit -ne 0) {
            if ($RequireResolver) { throw "cargo build of ua-resolver failed for $triple (exit $resolverExit)" }
            Write-Warning "ua-resolver build failed for $triple (exit $resolverExit); continuing without it."
            if (Test-Path $resolverDest) { Remove-Item $resolverDest -Force }
            continue
        }
        $resolverCandidates = @(
            (Join-Path $repoRoot "target\$triple\release\ua-resolver"),
            (Join-Path $repoRoot "crates\ua-resolver\target\$triple\release\ua-resolver")
        )
        $resolverBuilt = $resolverCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
        if (-not $resolverBuilt) {
            if ($RequireResolver) { throw "Built ua-resolver binary not found: $($resolverCandidates -join ', ')" }
            Write-Warning "ua-resolver binary not found after build for $triple; continuing without it."
            if (Test-Path $resolverDest) { Remove-Item $resolverDest -Force }
            continue
        }
        Copy-Item $resolverBuilt $resolverDest -Force
        $rSize = (Get-Item $resolverDest).Length
        Write-Host ("    -> {0} ({1:N1} MB)" -f $resolverDest, ($rSize / 1MB))
    } else {
        if ($RequireResolver) { throw "crates/ua-resolver/Cargo.toml not found (ua-resolver is required)." }
        if (Test-Path $resolverDest) { Remove-Item $resolverDest -Force }
        Write-Host '    ua-resolver crate not found (crates/ua-resolver) - skipped (optional).'
    }
}

Write-Host 'Done. Rebuild the APK with Gradle (:app:assembleDebug).'
