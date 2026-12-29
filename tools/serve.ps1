$ErrorActionPreference = 'Stop'

# DSH-прокси нужен только Kinobase (с прямого IP — капча «Проверка»).
# Глобально резолверу его не даём: через прокси CDN LordFilm отвечает 410.
$savedHttp = $env:HTTP_PROXY
$savedHttps = $env:HTTPS_PROXY

# DSH отдаёт и NO_PROXY, и no_proxy - Start-Process падает на дубле ключа.
foreach ($n in 'HTTP_PROXY','http_proxy','HTTPS_PROXY','https_proxy','NO_PROXY','no_proxy','ALL_PROXY','all_proxy') {
    [System.Environment]::SetEnvironmentVariable($n, $null, 'Process')
}

$root = 'D:\superpupercinema'

Get-CimInstance Win32_Process -Filter "Name='sc.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
    Where-Object { $_.CommandLine -like '*ua_resolver*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2

# Резолвер — без глобального прокси; прокси только для Kinobase через env.
if ($savedHttps -or $savedHttp) {
    $env:SC_KINOBASE_PROXY = if ($savedHttps) { $savedHttps } else { $savedHttp }
}
Start-Process -FilePath 'python' `
    -ArgumentList @("$root\tools\ua_resolver.py", '--port', '8790', '--host', '127.0.0.1') `
    -WorkingDirectory "$root\tools" -WindowStyle Hidden
[System.Environment]::SetEnvironmentVariable('SC_KINOBASE_PROXY', $null, 'Process')
Start-Sleep -Seconds 3

# Сервер: переменные ставим в текущий процесс, дочерний их унаследует
$env:SC_SOURCES_DEV_LOOPBACK = '1'
$env:SC_PLUGINS_DIR = "$root\plugins"

Start-Process -FilePath "$root\target\debug\sc.exe" `
    -ArgumentList @('serve', '--port', '8788', '--db', "$root\data\superpupercinema.db",
                    '--ui', "$root\ui\dist\index.html") `
    -WorkingDirectory $root -WindowStyle Hidden
Start-Sleep -Seconds 10

foreach ($url in 'http://127.0.0.1:8790/health', 'http://127.0.0.1:8788/api/sources/providers') {
    try {
        $r = Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 12
        if ($url -like '*providers*') {
            $j = $r.Content | ConvertFrom-Json
            Write-Host "$url -> $($j.providers.Count) providers"
            foreach ($p in $j.providers) { Write-Host "   $($p.id)" }
        } else {
            Write-Host "$url -> $($r.StatusCode)"
        }
    } catch {
        Write-Host "$url -> DOWN"
    }
}
