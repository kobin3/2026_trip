#Requires -Version 5.1
<#
.SYNOPSIS
    Starts the local travel/games web server and opens it in the browser.

.DESCRIPTION
    Runs server.js with Node.js. If the requested port is busy, the next free
    port is used automatically. Press Ctrl+C to stop the server.

    HTTPS is enabled by default because Godot Web games require a secure
    context; http://localhost is fine, but http://<LAN-IP> is not, so phones
    and other devices would see the "Secure Context is missing" error.
    The server generates a self-signed certificate in .certs/ on first run.
    Use -Http if you only need the trip pages on this PC and want no warning.

.PARAMETER Port
    Preferred port (default 3002).

.PARAMETER Root
    Folder to serve (default: the folder containing this script).

.PARAMETER NoBrowser
    Do not open the default browser.

.PARAMETER LocalOnly
    Listen on 127.0.0.1 only (no access from phones on the same Wi-Fi).

.PARAMETER Http
    Serve plain HTTP instead of HTTPS. Games will only work on localhost.

.PARAMETER Https
    Kept for backwards compatibility. HTTPS is already the default.

.PARAMETER TrustCert
    Also install the generated certificate into the current user's Trusted
    Root store, so this PC's browsers stop showing the self-signed warning.
    Optional; requires no administrator rights. Close and reopen the browser
    afterwards. Phones still show the warning until the certificate is
    installed on the phone.

.EXAMPLE
    .\start-server.ps1

.EXAMPLE
    .\start-server.ps1 -Port 8080 -NoBrowser

.EXAMPLE
    .\start-server.ps1 -Http

.EXAMPLE
    .\start-server.ps1 -TrustCert

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\start-server.ps1
#>
[CmdletBinding()]
param(
    [int]$Port = 3002,
    [string]$Root = '',
    [switch]$NoBrowser,
    [switch]$LocalOnly,
    [switch]$Http,
    [switch]$Https,
    [switch]$TrustCert
)

$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'Travel Server'

# Make Thai output from Node render correctly in older consoles.
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { $null = chcp 65001 } catch { }

function Stop-WithMessage {
    param([string]$Message)
    Write-Host ''
    Write-Host "  $Message" -ForegroundColor Red
    Write-Host ''
    if ($Host.Name -eq 'ConsoleHost') {
        Read-Host 'Press Enter to close'
    }
    exit 1
}

# ---------------------------------------------------------------- prerequisites

$scriptPath = $PSScriptRoot
if (-not $scriptPath) { $scriptPath = Split-Path -Parent $MyInvocation.MyCommand.Path }
if (-not $Root) { $Root = $scriptPath }
if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
    Stop-WithMessage "Root folder not found: $Root"
}
$Root = (Resolve-Path -LiteralPath $Root).Path

$serverFile = Join-Path $scriptPath 'server.js'
if (-not (Test-Path -LiteralPath $serverFile -PathType Leaf)) {
    Stop-WithMessage "server.js not found next to this script: $serverFile"
}

$node = (Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $node) {
    $candidates = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }

    if ($candidates) {
        $node = @($candidates)[0]
    } else {
        Stop-WithMessage @'
Node.js is not installed (or not in PATH).
Download the LTS version from https://nodejs.org/ then run this script again.
'@
    }
}

$useHttps = -not $Http
$scheme = if ($useHttps) { 'https' } else { 'http' }

# Refresh the static games/index.html snapshot (same data as /games/).
$galleryBuilder = Join-Path $scriptPath 'build-games-index.js'
if (Test-Path -LiteralPath $galleryBuilder -PathType Leaf) {
    try {
        & $node $galleryBuilder | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "generator exited with code $LASTEXITCODE" }
    } catch {
        Write-Host "  Could not refresh games/index.html: $($_.Exception.Message)" -ForegroundColor DarkGray
    }
}

# ---------------------------------------------------------------- port selection

function Test-PortFree {
    param([int]$Candidate)
    $listener = $null
    try {
        $address = if ($LocalOnly) { [System.Net.IPAddress]::Loopback } else { [System.Net.IPAddress]::Any }
        $listener = New-Object System.Net.Sockets.TcpListener($address, $Candidate)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) {
            try { $listener.Stop() } catch { }
        }
    }
}

$preferred = $Port
$port = $Port
$limit = $Port + 20
while (-not (Test-PortFree -Candidate $port)) {
    if ($port -ge $limit) {
        Stop-WithMessage "No free port found in range $preferred-$limit. Close the other server or pass -Port."
    }
    $port++
}
if ($port -ne $preferred) {
    Write-Host "  Port $preferred is busy; using $port instead." -ForegroundColor Yellow
}

# ---------------------------------------------------------------- certificate

# The certificate is generated by server.js too; generating it here lets
# -TrustCert import exactly the same file the server will use.
$certDir = Join-Path $Root '.certs'
$certFile = Join-Path $certDir 'dev-cert.pem'

if ($TrustCert -and -not $useHttps) {
    Write-Host '  -TrustCert ignored because -Http was requested.' -ForegroundColor Yellow
}
elseif ($TrustCert) {
    try {
        $generator = "const d = require(process.argv[1]); d.ensureDevCert(process.argv[2], {});"
        & $node -e $generator (Join-Path $scriptPath 'dev-cert.js') $certDir
        if ($LASTEXITCODE -ne 0) { throw "certificate generator exited with code $LASTEXITCODE" }
        if (-not (Test-Path -LiteralPath $certFile -PathType Leaf)) { throw "certificate not found: $certFile" }

        $certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certFile)
        $alreadyThere = Get-ChildItem Cert:\CurrentUser\Root -ErrorAction SilentlyContinue |
            Where-Object { $_.Thumbprint -eq $certificate.Thumbprint }

        if ($alreadyThere) {
            Write-Host '  Certificate already trusted for the current user.' -ForegroundColor Green
        } else {
            # certutil adds to the current user's Root store without a modal dialog.
            & certutil.exe -addstore -f -user Root $certFile | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "certutil exited with code $LASTEXITCODE" }
            Write-Host '  Certificate trusted for the current user.' -ForegroundColor Green
            Write-Host '  Restart the browser to stop seeing the security warning.' -ForegroundColor DarkGray
        }
    } catch {
        Write-Host "  Could not trust the certificate: $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '  The server will still start; just accept the browser warning.' -ForegroundColor DarkGray
    }
}

# ---------------------------------------------------------------- run

$nodeArgs = @(
    $serverFile,
    '--port', "$port",
    '--root', $Root,
    '--host', $(if ($LocalOnly) { '127.0.0.1' } else { '0.0.0.0' })
)
if ($useHttps) { $nodeArgs += '--https' }
if (-not $NoBrowser) { $nodeArgs += '--open' }

$nodeVersion = & $node --version
Write-Host ''
Write-Host "  Travel server starting... [$($scheme.ToUpper())]" -ForegroundColor Cyan
Write-Host "  Node $nodeVersion  |  serving $Root" -ForegroundColor DarkGray
Write-Host "  URL:  ${scheme}://localhost:$port" -ForegroundColor DarkGray
if ($useHttps) {
    Write-Host '  HTTPS: self-signed certificate (accept the browser warning once)' -ForegroundColor DarkGray
} else {
    Write-Host '  HTTP: games will not run if opened from a phone / LAN IP' -ForegroundColor DarkGray
}
Write-Host ''

try {
    & $node @nodeArgs
    $exitCode = $LASTEXITCODE
} finally {
    Write-Host '  Server stopped.' -ForegroundColor DarkGray
}

exit $exitCode
