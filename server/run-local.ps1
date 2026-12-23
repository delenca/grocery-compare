<#
  Starts the Grocery Compare proxy locally and (optionally) exposes it over HTTPS
  with a Cloudflare quick tunnel, then prints the URL to paste into the app.

  Usage:
    powershell -ExecutionPolicy Bypass -File server\run-local.ps1

  Requires Node 18+. For the tunnel: winget install Cloudflare.cloudflared
  (or use ngrok: ngrok http 3000)
#>
param(
    [int]$Port = 3000,
    [switch]$NoTunnel,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
$serverDir = $PSScriptRoot
$logDir = Join-Path $env:TEMP 'grocery-proxy'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$serverOut = Join-Path $logDir 'server.out.log'
$serverErr = Join-Path $logDir 'server.err.log'
$tunnelOut = Join-Path $logDir 'tunnel.out.log'
$tunnelErr = Join-Path $logDir 'tunnel.err.log'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js 18+ is required: https://nodejs.org'
}

Write-Host "Starting proxy on port $Port ..."
$serverProc = Start-Process node -ArgumentList 'server.js' -WorkingDirectory $serverDir -PassThru -WindowStyle Hidden `
    -RedirectStandardOutput $serverOut -RedirectStandardError $serverErr
$tunnelProc = $null

try {
    $healthy = $false
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $r = Invoke-WebRequest -Uri "http://localhost:$Port/health" -UseBasicParsing -TimeoutSec 3
            if ($r.StatusCode -eq 200) { $healthy = $true; break }
        } catch { }
    }
    if (-not $healthy) { throw "Proxy did not start - see $serverErr" }
    Write-Host "Proxy is running on http://localhost:$Port"

    $publicUrl = $null
    if (-not $NoTunnel) {
        if (Get-Command cloudflared -ErrorAction SilentlyContinue) {
            Write-Host 'Starting Cloudflare tunnel ...'
            $tunnelProc = Start-Process cloudflared -ArgumentList "tunnel --url http://localhost:$Port" `
                -PassThru -WindowStyle Hidden -RedirectStandardOutput $tunnelOut -RedirectStandardError $tunnelErr
            for ($i = 0; $i -lt 60; $i++) {
                Start-Sleep -Milliseconds 500
                $text = ''
                if (Test-Path $tunnelErr) { $text += Get-Content $tunnelErr -Raw -ErrorAction SilentlyContinue }
                if (Test-Path $tunnelOut) { $text += Get-Content $tunnelOut -Raw -ErrorAction SilentlyContinue }
                $match = [regex]::Match($text, 'https://[a-z0-9-]+\.trycloudflare\.com')
                if ($match.Success) {
                    $publicUrl = $match.Value
                    break
                }
            }
            if (-not $publicUrl) { Write-Host 'Tunnel did not report a URL - see the log files in %TEMP%\grocery-proxy' }
        } else {
            Write-Host 'cloudflared not found. Install it with: winget install Cloudflare.cloudflared'
            Write-Host '...or run ngrok http 3000 in another window.'
        }
    }

    Write-Host ''
    if ($publicUrl) {
        Write-Host 'Paste this URL into the app: Settings -> Coles proxy' -ForegroundColor Green
        Write-Host "  $publicUrl" -ForegroundColor Cyan
    } else {
        Write-Host "Proxy URL (only reachable from this network): http://localhost:$Port"
    }
    Write-Host ''

    if (-not $SelfTest) {
        Read-Host 'Press Enter to stop the proxy'
    } else {
        Write-Host 'Self-test finished.'
    }
} finally {
    if ($tunnelProc -and -not $tunnelProc.HasExited) { Stop-Process -Id $tunnelProc.Id -Force }
    if ($serverProc -and -not $serverProc.HasExited) { Stop-Process -Id $serverProc.Id -Force }
    Write-Host 'Proxy stopped.'
}
