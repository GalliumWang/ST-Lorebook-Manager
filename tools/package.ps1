param(
    [string]$OutputPath = ""
)

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$manifestPath = Join-Path $projectRoot "manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "manifest.json not found at $manifestPath"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$manifest.version
if ([string]::IsNullOrWhiteSpace($version)) {
    throw "manifest.json is missing a valid 'version' field"
}

if ([string]::IsNullOrWhiteSpace($OutputPath)) {
    $parentDir = Split-Path -Parent $projectRoot
    $OutputPath = Join-Path $parentDir "ST-Lorebook-Manager-v$version.zip"
}

$runtimeFiles = @(
    "manifest.json",
    "index.js",
    "style.css",
    "src/utils.js",
    "src/schema.js",
    "src/folders.js",
    "src/adapter.js",
    "src/dialogs.js",
    "src/manager.js",
    "README.md",
    "LICENSE"
)

foreach ($rel in $runtimeFiles) {
    $full = Join-Path $projectRoot ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)
    if (-not (Test-Path -LiteralPath $full)) {
        throw "Required package file missing: $rel ($full)"
    }
}

$outDir = Split-Path -Parent $OutputPath
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}

if (Test-Path -LiteralPath $OutputPath) {
    Remove-Item -LiteralPath $OutputPath -Force
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$fileStream = [System.IO.File]::Open($OutputPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
try {
    $zip = New-Object System.IO.Compression.ZipArchive($fileStream, [System.IO.Compression.ZipArchiveMode]::Create, $false)
    try {
        foreach ($rel in $runtimeFiles) {
            $full = Join-Path $projectRoot ($rel -replace '/', [IO.Path]::DirectorySeparatorChar)
            $entryName = "ST-Lorebook-Manager/" + ($rel -replace '\\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip,
                $full,
                $entryName,
                [System.IO.Compression.CompressionLevel]::Optimal
            ) | Out-Null
        }
    } finally {
        $zip.Dispose()
    }
} finally {
    $fileStream.Dispose()
}

Write-Host "Packaged ST-Lorebook-Manager v$version -> $OutputPath"
