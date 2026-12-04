# Launch Lift Vision (FastAPI CV Backend + Vite Studio UI)
$ErrorActionPreference = "Stop"
$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$parentDir = Split-Path -Parent $appDir
$repoRoot = if ((Split-Path -Leaf $parentDir) -eq "apps") { Split-Path -Parent $parentDir } else { $appDir }

function Import-DotEnv([string]$Path, [hashtable]$Target) {
  if (-not (Test-Path $Path)) { return }
  foreach ($rawLine in Get-Content -Path $Path -Encoding UTF8) {
    $line = $rawLine.Trim()
    if (-not $line -or $line.StartsWith("#")) { continue }
    if ($line.StartsWith("export ")) { $line = $line.Substring(7).Trim() }
    $eqIdx = $line.IndexOf("=")
    if ($eqIdx -lt 1) { continue }
    $k = $line.Substring(0, $eqIdx).Trim()
    $v = $line.Substring($eqIdx + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
      if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
    } else {
      $v = ($v -replace '\s+#.*$', '').Trim()
    }
    $Target[$k] = $v
  }
}

$envMap = @{}
if ($repoRoot -ne $appDir) {
  Import-DotEnv (Join-Path $repoRoot ".env") $envMap
}
Import-DotEnv (Join-Path $appDir ".env") $envMap

function Get-ConfigValue([string]$Key, [string]$Default) {
  $procVal = [Environment]::GetEnvironmentVariable($Key)
  if (-not [string]::IsNullOrWhiteSpace($procVal)) { return $procVal.Trim() }
  if ($envMap.ContainsKey($Key) -and -not [string]::IsNullOrWhiteSpace($envMap[$Key])) {
    return $envMap[$Key].Trim()
  }
  return $Default
}

foreach ($tool in @("ffmpeg", "ffprobe")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    Write-Error "Missing required dependency '$tool' on PATH. Install FFmpeg first: winget install Gyan.FFmpeg"
    exit 1
  }
}

$venvPy = Join-Path $appDir ".venv\Scripts\python.exe"
if (-not (Test-Path $venvPy)) {
  Write-Error "Missing Python virtual environment at '$venvPy'. Run: python -m venv .venv && .\.venv\Scripts\python.exe -m pip install -r requirements.txt"
  exit 1
}

$webDir = Join-Path $appDir "web"
if (-not (Test-Path (Join-Path $webDir "node_modules"))) {
  Write-Error "Missing frontend dependencies in '$webDir\node_modules'. Run: cd web && npm install"
  exit 1
}

$backendHost = Get-ConfigValue "LIFT_VISION_BACKEND_HOST" "127.0.0.1"
$backendPort = Get-ConfigValue "LIFT_VISION_BACKEND_PORT" "8742"
$webHost = Get-ConfigValue "LIFT_VISION_WEB_HOST" "127.0.0.1"
$webPort = Get-ConfigValue "LIFT_VISION_WEB_PORT" "5175"
$allowTunnel = Get-ConfigValue "LIFT_VISION_ALLOW_TUNNEL_HOSTS" "false"

# Propagate resolved settings to child Vite process
$env:LIFT_VISION_BACKEND_HOST = $backendHost
$env:LIFT_VISION_BACKEND_PORT = $backendPort
$env:LIFT_VISION_WEB_HOST = $webHost
$env:LIFT_VISION_WEB_PORT = $webPort
$env:LIFT_VISION_ALLOW_TUNNEL_HOSTS = $allowTunnel

Write-Host "Starting Lift Vision CV Backend on http://${backendHost}:${backendPort} ..."
$backend = Start-Process -FilePath $venvPy -ArgumentList "-m", "uvicorn", "backend.server:app", "--host", $backendHost, "--port", $backendPort, "--app-dir", $appDir -PassThru

Write-Host "Starting Lift Vision Studio UI on http://${webHost}:${webPort} ..."
Push-Location $webDir
try {
  npm run dev -- --host $webHost --port $webPort
} finally {
  Pop-Location
  if ($backend -and -not $backend.HasExited) {
    Stop-Process -Id $backend.Id -Force -ErrorAction SilentlyContinue
  }
}
