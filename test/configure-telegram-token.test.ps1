Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $projectRoot "scripts\configure-telegram-token.ps1"
$testRoot = Join-Path $env:TEMP ("telegram-token-test-" + [guid]::NewGuid().ToString("N"))
$testScriptDirectory = Join-Path $testRoot "scripts"
$testScriptPath = Join-Path $testScriptDirectory "configure-telegram-token.ps1"
$tokenFile = Join-Path $testRoot "data\telegram-bot-token.txt"
$dataDirectory = Split-Path -Parent $tokenFile

try {
    New-Item -ItemType Directory -Path $testScriptDirectory | Out-Null
    Copy-Item -LiteralPath $scriptPath -Destination $testScriptPath
    $fakeToken = "12345:" + ("A" * 32)
    $secureToken = ConvertTo-SecureString $fakeToken -AsPlainText -Force
    & $testScriptPath -SecureToken $secureToken

    $savedToken = (Get-Content -Raw -LiteralPath $tokenFile).Trim()
    $acl = Get-Acl -LiteralPath $tokenFile
    if ($savedToken -ne $fakeToken) {
        throw "The saved test token did not match."
    }
    if (-not $acl.AreAccessRulesProtected) {
        throw "The test token file still inherits permissions."
    }

    Write-Host "Telegram token configuration test passed."
}
finally {
    if (Test-Path -LiteralPath $tokenFile) {
        [IO.File]::Delete($tokenFile)
    }
    if (Test-Path -LiteralPath $dataDirectory) {
        [IO.Directory]::Delete($dataDirectory)
    }
    if (Test-Path -LiteralPath $testScriptPath) {
        [IO.File]::Delete($testScriptPath)
    }
    if (Test-Path -LiteralPath $testScriptDirectory) {
        [IO.Directory]::Delete($testScriptDirectory)
    }
    if (Test-Path -LiteralPath $testRoot) {
        [IO.Directory]::Delete($testRoot)
    }
}
