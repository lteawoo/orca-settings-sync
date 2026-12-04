# This script runs on a disposable Windows CI runner. The readable control file
# distinguishes an inaccessible backup from a broken test account or parent path.
param($Root, $Control, $Legacy, $Database, $Keys)
$ErrorActionPreference = 'Stop'
$user = 'orca_' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$password = [guid]::NewGuid().ToString('N') + 'aA1!'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class BackupAccessTest {
    [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    public static extern bool LogonUser(string user, string domain, string password,
        int logonType, int provider, out SafeAccessTokenHandle token);
}
'@
New-LocalUser $user -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null
try {
    $sid = (Get-LocalUser $user).SID.Value
    & icacls $Root /grant "*${sid}:(OI)(CI)(RX)" | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot grant access to the control file' }
    $token = $null
    if (![BackupAccessTest]::LogonUser($user, '.', $password, 2, 0, [ref]$token)) {
        throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
    try {
        [Security.Principal.WindowsIdentity]::RunImpersonated($token, [Action]{
            if ([IO.File]::ReadAllText($Control) -ne 'readable') { throw 'Control file is unreadable' }
            foreach ($file in @($Legacy, $Database, $Keys)) {
                try { [IO.File]::OpenRead($file).Dispose() }
                catch [UnauthorizedAccessException] { continue }
                throw "Other account could read $file"
            }
        })
    } finally { $token.Dispose() }
} finally { Remove-LocalUser $user }
