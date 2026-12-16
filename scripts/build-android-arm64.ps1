# Single ABI build keeps the package ID, signing configuration and version code.
# Keep a universal APK available for older ARMv7 and x86_64 devices.
[CmdletBinding()]
param([string]$ApiBaseUrl)

$ErrorActionPreference = "Stop"
Push-Location (Join-Path $PSScriptRoot "..\mobile_flutter")
try {
    $options = @("build", "apk", "--release", "--target-platform", "android-arm64")
    if ($ApiBaseUrl) { $options += "--dart-define=API_BASE_URL=$ApiBaseUrl" }
    & flutter @options
    if ($LASTEXITCODE) { throw "ARM64 build failed" }
    $output = "build\app\outputs\flutter-apk"
    $archive = [System.IO.Compression.ZipFile]::OpenRead((Resolve-Path "$output\app-release.apk").Path)
    try {
        $libraries = $archive.Entries.FullName | Where-Object { $_ -like "lib/*/*.so" }
        if ($libraries -notcontains "lib/arm64-v8a/libapp.so" -or
            $libraries -notcontains "lib/arm64-v8a/libflutter.so" -or
            ($libraries | Where-Object { $_ -notlike "lib/arm64-v8a/*" })) {
            throw "Unexpected native libraries for ARM64"
        }
    } finally {
        $archive.Dispose()
    }
    Copy-Item -LiteralPath "$output\app-release.apk" -Destination "$output\BlueWaste-arm64.apk"
    Get-FileHash -Algorithm SHA256 -LiteralPath "$output\BlueWaste-arm64.apk"
} finally {
    Pop-Location
}
