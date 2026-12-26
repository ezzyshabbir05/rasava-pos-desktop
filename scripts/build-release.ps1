# One-command release build for Rasava Orbit Desktop (Milestone 2E).
$ErrorActionPreference = "Stop"

Write-Host "[1/3] Building React UI..."
npm run build:ui

Write-Host "[2/3] Building release rasava-pos-bridge..."
cargo build --release --manifest-path bridge/Cargo.toml

Write-Host "[3/3] Packaging Windows NSIS installer..."
npx electron-builder --win nsis

Write-Host "Release artifacts written to dist/"
