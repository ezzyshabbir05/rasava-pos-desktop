# One-command release build for Rasava Orbit Desktop.
$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot

Push-Location $ProjectRoot
try {
    Write-Host "[1/2] Building React UI..."
    npm run build:ui
    if ($LASTEXITCODE -ne 0) {
        throw "UI build failed (exit code $LASTEXITCODE)."
    }

    Write-Host "[2/2] Packaging Windows NSIS installer..."
    npx electron-builder --win nsis
    if ($LASTEXITCODE -ne 0) {
        throw "Packaging failed (exit code $LASTEXITCODE)."
    }

    Write-Host "Release artifacts written to $ProjectRoot\release\"
}
finally {
    Pop-Location
}
