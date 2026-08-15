[CmdletBinding()]
param(
    [Security.SecureString]$SecureToken
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDirectory = Join-Path $projectRoot "data"
$tokenFile = Join-Path $dataDirectory "telegram-bot-token.txt"

if (-not $SecureToken) {
    $SecureToken = Read-Host "Paste the BotFather token" -AsSecureString
}
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureToken)
try {
    $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer).Trim()
    if ($token -notmatch '^\d{5,20}:[A-Za-z0-9_-]{30,}$') {
        throw "The Telegram bot token format is invalid."
    }
    [IO.Directory]::CreateDirectory($dataDirectory) | Out-Null
    [IO.File]::WriteAllText($tokenFile, $token + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))

    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule(
        $identity,
        [Security.AccessControl.FileSystemRights]::FullControl,
        [Security.AccessControl.AccessControlType]::Allow
    )
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $tokenFile -AclObject $acl
    Write-Host "Telegram token saved to the local data directory. Restart Policy Watch."
}
finally {
    if ($pointer -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
    if (Get-Variable token -ErrorAction SilentlyContinue) { $token = $null }
}
