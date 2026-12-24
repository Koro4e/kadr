$ErrorActionPreference = 'Continue'

# DSH подсовывает в окружение и NO_PROXY, и no_proxy — PowerShell падает на
# этом в Start-Process. Чистим дубли и запускаем сервер.
foreach ($n in 'HTTP_PROXY','http_proxy','HTTPS_PROXY','https_proxy','NO_PROXY','no_proxy','ALL_PROXY','all_proxy') {
    [System.Environment]::SetEnvironmentVariable($n, $null, 'Process')
}

$root = 'D:\superpupercinema'
$env:SC_SOURCES_DEV_LOOPBACK = '1'

$resolver = "$root\tools\ua_resolver.py"

Start-Process -FilePath 'python' `
    -ArgumentList @($resolver, '--port', '8790') `
    -WindowStyle Hidden `
    -RedirectStandardOutput "$env:TEMP\ua_resolver.out" `
    -RedirectStandardError "$env:TEMP\ua_resolver.err"

Start-Sleep -Seconds 3

Start-Process -FilePath "$root\target\debug\sc.exe" `
    -ArgumentList @('serve', '--port', '8788', '--db', "$root\data\superpupercinema.db",
                    '--ui', "$root\ui\dist\index.html") `
    -WindowStyle Hidden `
    -RedirectStandardOutput "$env:TEMP\kadr.out.log" `
    -RedirectStandardError "$env:TEMP\kadr.err.log"

Start-Sleep -Seconds 8

foreach ($url in 'http://127.0.0.1:8790/health', 'http://127.0.0.1:8788/api/health') {
    try {
        $r = Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 8
        Write-Host "$url -> $($r.StatusCode)"
    } catch {
        Write-Host "$url -> DOWN"
    }
}
