# Creates a Cloudflare Hyperdrive config from a JSON file in the step folder.
#
# The password is read with Read-Host -AsSecureString and is never written to a
# file. After Wrangler prints the Hyperdrive id, paste it into wrangler.jsonc:
#   hyperdrive.json           -> HYPERDRIVE
#   hyperdrive-enterprise.json -> HYPERDRIVE_ENTERPRISE
#
# Run from the step-09-generative-ui-mcp-apps folder:
#   npm run hyperdrive:create
#   npm run hyperdrive:create:enterprise
#   # or: powershell -NoProfile -ExecutionPolicy Bypass -File db/create-hyperdrive.ps1 -Config hyperdrive-enterprise.json

param(
  [string]$Config = "hyperdrive.json"
)

$ErrorActionPreference = "Stop"

$stepRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $stepRoot $Config

if (-not (Test-Path $configPath)) {
  throw "$Config not found at $configPath"
}

$config = Get-Content $configPath -Raw | ConvertFrom-Json

if ($config.origin.host -like "*<*" -or $config.origin.host -like "REPLACE-*") {
  throw "Update the placeholder host in $Config with your Neon branch host first."
}

$secure = Read-Host "Password for Postgres role '$($config.origin.user)'" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  $encodedPassword = [Uri]::EscapeDataString($password)
  $connectionString = "postgresql://$($config.origin.user):$encodedPassword@$($config.origin.host):$($config.origin.port)/$($config.origin.database)?sslmode=$($config.origin.sslmode)"

  Push-Location $stepRoot
  try {
    npx wrangler hyperdrive create $config.name `
      --connection-string="$connectionString" `
      --caching-disabled
  } finally {
    Pop-Location
    Remove-Variable password -ErrorAction SilentlyContinue
    Remove-Variable encodedPassword -ErrorAction SilentlyContinue
    Remove-Variable connectionString -ErrorAction SilentlyContinue
  }
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
