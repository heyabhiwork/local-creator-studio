$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
  throw 'Python 3 was not found. Install Python 3, then run this script again.'
}

python .\app_server.py
