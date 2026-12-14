# Creates the Cloudflare Hyperdrive config from ../hyperdrive.json.
#
# The password is read with Read-Host -AsSecureString and is never written to a
# file. After Wrangler prints the Hyperdrive id, paste it into
# wrangler.jsonc -> hyperdrive[0].id.
#
# Run from the step-06-neon-production folder:
#   npm run hyperdrive:create
#   # or: powershell -NoProfile -ExecutionPolicy Bypass -File db/create-hyperdrive.ps1

$ErrorActionPreference = "Stop"

$stepRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $stepRoot "hyperdrive.json"

if (-not (Test-Path $configPath)) {
  throw "hyperdrive.json not found at $configPath"
}

$config = Get-Content $configPath -Raw | ConvertFrom-Json

if ($config.origin.host -like "*<*") {
  throw "Update the placeholder host in hyperdrive.json with your step-06 production branch host first."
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
