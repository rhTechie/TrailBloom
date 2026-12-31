# TrailBloom one-click local startup script (Windows PowerShell)
# Usage: .\run.ps1  (opens server at http://127.0.0.1:8765/)
# Optional: .\run.ps1 -InputDir ..\downloads -DataDir .\data -Port 8765 -OpenBrowser
# Environment overrides per frozen spec 15.4 (e.g. $env:MAP_TILE_URL, $env:FFMPEG_PATH) are inherited by the server.

param(
    [string]$InputDir = "../downloads",
    [string]$DataDir = "./data",
    [int]$Port = 8765,
    [switch]$SkipInstall,
    [switch]$OpenBrowser = ($env:TRAILBLOOM_OPEN_BROWSER -eq "1"),
    [switch]$ForceScan
)

$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
Set-Location $Root

Write-Host "=== TrailBloom local launcher ===" -ForegroundColor Cyan
Write-Host "Root: $Root"

# 0. If the local server is already listening, reuse it instead of crashing with "address already in use".
$ExistingListener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($ExistingListener) {
    $HealthUrl = "http://127.0.0.1:$Port/api/v1/health"
    try {
        $Health = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 3 -ErrorAction Stop
        if ($Health.status -eq "ok") {
            Write-Host "TrailBloom 已在 http://127.0.0.1:$Port/ 运行，直接复用现有服务。" -ForegroundColor Green
            if ($OpenBrowser) { Start-Process "http://127.0.0.1:$Port/" }
            exit 0
        }
    } catch {
        throw "端口 $Port 已被进程 PID=$($ExistingListener.OwningProcess) 占用，但 TrailBloom 健康检查未通过。请先关闭该进程后重试。"
    }
}

# 1. Resolve or create Python 3.12 virtual environment (.venv)
$VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $VenvPy)) {
    Write-Host "Creating Python 3.12 virtual environment at .venv ..." -ForegroundColor Yellow
    $pythonCmd = $null
    if (Get-Command py -ErrorAction SilentlyContinue) {
        $pythonCmd = @("py", "-3.12")
    } elseif (Test-Path "D:\Phthon3_12\python.exe") {
        $pythonCmd = @("D:\Phthon3_12\python.exe")
    } else {
        $pythonCmd = @("python")
    }
    & $pythonCmd[0] $pythonCmd[1..($pythonCmd.Count - 1)] -m venv (Join-Path $Root ".venv")
    if (-not (Test-Path $VenvPy)) {
        throw "Failed to create .venv. Please install Python 3.12.x first."
    }
}

# Check backend dependencies and install only if missing
$depsOk = $false
try {
    & $VenvPy -c "import fastapi, uvicorn, fitparse, pydantic, orjson, pytest, httpx" 2>$null
    if ($LASTEXITCODE -eq 0) { $depsOk = $true }
} catch { $depsOk = $false }

if (-not $depsOk -and -not $SkipInstall) {
    Write-Host "Installing frozen Python requirements..." -ForegroundColor Yellow
    & $VenvPy -m pip install -r requirements.txt --timeout 30
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Default PyPI failed; retrying with Tsinghua mirror..." -ForegroundColor Yellow
        & $VenvPy -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple --timeout 30
        if ($LASTEXITCODE -ne 0) { throw "pip install failed" }
    }
}

# 2. Frontend dependencies and build (package.json and vite.config.ts at TrailBloom root)
$NodeModules = Join-Path $Root "node_modules"
$DistIndex = Join-Path $Root "frontend\dist\index.html"
if (-not $SkipInstall -and -not (Test-Path $NodeModules)) {
    Write-Host "Installing frontend packages via npm ci..." -ForegroundColor Yellow
    & npm ci --cache (Join-Path $Root ".npm-cache")
    if ($LASTEXITCODE -ne 0) {
        & npm ci --cache (Join-Path $Root ".npm-cache") --registry=https://registry.npmmirror.com
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    }
}

if (-not (Test-Path $DistIndex)) {
    Write-Host "Building frontend dist..." -ForegroundColor Yellow
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
}

# 3. Initial scan if database missing (incremental; read-only FIT source)
$ResolvedDataDir = [System.IO.Path]::GetFullPath((Join-Path $Root $DataDir))
$DbFile = Join-Path $ResolvedDataDir "index.sqlite"
if (-not (Test-Path $DbFile) -or $ForceScan) {
    Write-Host "Running FIT scan (input: $InputDir)..." -ForegroundColor Yellow
    $scanArgs = @("-m", "backend.app.interfaces.cli", "scan", "--input", $InputDir, "--data-dir", $DataDir)
    if ($ForceScan) { $scanArgs += "--force" }
    & $VenvPy @scanArgs
    if ($LASTEXITCODE -ne 0) { throw "Initial scan failed" }
}

if ($OpenBrowser) {
    Start-Job -ScriptBlock {
        param($p)
        Start-Sleep -Seconds 3
        Start-Process "http://127.0.0.1:$p/"
    } -ArgumentList $Port | Out-Null
}

Write-Host "Starting TrailBloom on http://127.0.0.1:$Port/ (Ctrl+C to stop)" -ForegroundColor Green
& $VenvPy -m backend.app.interfaces.cli serve --host 127.0.0.1 --port $Port --input $InputDir --data-dir $DataDir
