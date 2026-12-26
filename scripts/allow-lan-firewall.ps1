# Adds Windows Firewall inbound rule for Rasava Orbit LAN Hub (TCP 7000).
# Run elevated (as Administrator) during install or manually from Settings.
param(
  [int]$Port = 7000,
  [switch]$Remove
)

$RuleName = "Rasava Orbit LAN Hub (TCP $Port)"

if ($Remove) {
  netsh advfirewall firewall delete rule name="$RuleName" | Out-Null
  Write-Output "Removed firewall rule: $RuleName"
  exit 0
}

$existing = netsh advfirewall firewall show rule name="$RuleName" 2>$null
if ($LASTEXITCODE -ne 0 -or $existing -match "No rules match") {
  netsh advfirewall firewall add rule name="$RuleName" dir=in action=allow protocol=TCP localport=$Port profile=private | Out-Null
  Write-Output "Added firewall rule: $RuleName"
} else {
  Write-Output "Firewall rule already present: $RuleName"
}
