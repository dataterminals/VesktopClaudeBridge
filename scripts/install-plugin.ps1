<#
.SYNOPSIS
    Copies the plugin into an Equicord/Vencord checkout's userplugins folder.

.DESCRIPTION
    Userplugins are compiled into the client bundle, so they have to live inside
    the Equicord source tree. You will need to re-run this (and rebuild) after
    every Equicord update, which is the main ongoing cost of this project.

    With -Build it also writes the aliases Vesktop needs to accept the build as a
    custom "Vencord Location". See the comment on Set-VesktopAliases below.

.PARAMETER EquicordPath
    Root of your Equicord (or Vencord) checkout - the folder containing src/.

.PARAMETER Build
    Also run `pnpm build` afterwards, then write the Vesktop aliases.

.EXAMPLE
    .\scripts\install-plugin.ps1 -EquicordPath D:\Equicord -Build

.NOTES
    Keep this file ASCII-only. Windows PowerShell 5.1 reads a BOM-less script as
    CP1252, where a UTF-8 em-dash (E2 80 94) ends with 0x94 - a curly closing
    quote - which terminates the enclosing string and turns the rest of the file
    into a parse error. An em-dash inside a throw message was enough to make this
    script fail to parse at all.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string] $EquicordPath,

    [switch] $Build
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repoRoot "plugin"

if (-not (Test-Path (Join-Path $EquicordPath "src"))) {
    throw "No src/ under '$EquicordPath' - that doesn't look like an Equicord checkout."
}

function Invoke-Pnpm {
    param([Parameter(Mandatory = $true)][string[]] $PnpmArgs)

    # CI=true stops pnpm asking questions nobody is there to answer. Without it,
    # a node_modules that is merely out of sync with the lockfile makes pnpm
    # prompt "would you like to run pnpm install?", and a non-interactive console
    # answers EOF - at which point pnpm gives up and exits 0. A build that never
    # ran, reported as success. That is exactly how this script once wrote fresh
    # aliases over a week-old bundle and printed "Built."
    $previousCi = $env:CI
    $env:CI = "true"
    try {
        & pnpm @PnpmArgs
        if ($LASTEXITCODE -eq 0) { return }

        # pnpm tries to self-switch to the version pinned in package.json#packageManager,
        # which fails on some setups. Fall back to whatever pnpm is on PATH.
        Write-Host "pnpm failed; retrying without packageManager self-switching..." -ForegroundColor Yellow
        & pnpm --config.manage-package-manager-versions=false @PnpmArgs
        if ($LASTEXITCODE -ne 0) { throw "pnpm $($PnpmArgs -join ' ') failed" }
    } finally {
        $env:CI = $previousCi
    }
}

function Set-VesktopAliases {
    param(
        [Parameter(Mandatory = $true)][string] $DistDir,
        # Stamped just before the build ran. Anything older than this was not
        # produced by it - see the staleness check below.
        [Parameter(Mandatory = $true)][datetime] $NewerThan
    )

    # Vesktop validates a custom Vencord Location by looking for Vencord's release
    # asset names (isValidVencordInstall in src/main/utils/vencordLoader.ts) and
    # require()s vencordDesktopMain.js from its own main process. Equicord doesn't
    # build those names, so a stock Equicord dist is rejected as "invalid".
    #
    # Use dist/equibop, NOT dist/desktop. Equibop is Equicord's Vesktop fork, so
    # equibop/main.js is the "host app loads Vencord" entry point Vesktop wants.
    # dist/desktop/patcher.js is the other thing entirely - it rewrites Discord's
    # own app.asar and pulls in discord_desktop_core. Hand that to Vesktop and it
    # hangs on the splash screen with no error.
    #
    # The copies go in beside the originals rather than in a folder of their own:
    # main.js resolves preload.js and renderer.css from its own __dirname, so both
    # sets of names have to sit in the same directory.
    #
    # These are copies of build output, so they go stale the moment Equicord is
    # rebuilt - which is why this runs as part of -Build rather than once by hand.
    $aliases = [ordered]@{
        "main.js"      = "vencordDesktopMain.js"
        "preload.js"   = "vencordDesktopPreload.js"
        "renderer.js"  = "vencordDesktopRenderer.js"
        "renderer.css" = "vencordDesktopRenderer.css"
    }

    foreach ($real in $aliases.Keys) {
        $from = Join-Path $DistDir $real
        if (-not (Test-Path $from)) {
            throw "Expected '$from' after the build but it isn't there. Did the Equicord build layout change?"
        }

        # The build claimed to succeed, so this file must have just been written.
        # Checking existence alone is what let a silent build failure through
        # once already: pnpm bailed on a prompt and exited 0, every file was
        # still sitting there from a build a week earlier, and this function
        # copied that week-old bundle onto the alias names and reported success.
        # The user then restarts Vesktop into the old plugin with nothing
        # anywhere admitting why nothing changed. An mtime is a weak check, but
        # it is exactly strong enough for "did the thing that just ran write
        # this", which is the only question being asked.
        $written = (Get-Item $from).LastWriteTime
        if ($written -lt $NewerThan) {
            throw "'$from' was last written $written, before the build started $NewerThan - so the build did not actually produce it. Something failed quietly; re-run and read the pnpm output above."
        }

        # The alias can already be the same file: once hardlinked to its source,
        # the build's in-place write updates both names, and Copy-Item onto
        # itself fails with "being used by another process" after a good build.
        # Same mtime and size as a file this build just wrote means it's current.
        $to = Join-Path $DistDir $aliases[$real]
        if ((Test-Path $to) -and (Get-Item $to).LastWriteTime -eq $written -and (Get-Item $to).Length -eq (Get-Item $from).Length) {
            Write-Host "  $real -> $($aliases[$real]) (already current)"
            continue
        }

        Copy-Item $from -Destination $to -Force
        Write-Host "  $real -> $($aliases[$real])"
    }

    # Vesktop also requires a package.json in the folder; Equicord already writes one.
    if (-not (Test-Path (Join-Path $DistDir "package.json"))) {
        throw "No package.json in '$DistDir' - Vesktop will reject this folder."
    }

    # Guard the mixup above: if this is the Discord-injection build, bail loudly.
    if (Select-String -Path (Join-Path $DistDir "vencordDesktopMain.js") -Pattern "discord_desktop_core" -Quiet) {
        throw "'$DistDir' looks like the Discord app.asar patcher, not a Vesktop host build. Point at dist\equibop."
    }
}

# Keep shared/protocol.ts and the plugin's copy in step before anything ships.
Write-Host "Syncing protocol..." -ForegroundColor Cyan
& node (Join-Path $repoRoot "scripts\sync-protocol.mjs")
if ($LASTEXITCODE -ne 0) { throw "protocol sync failed" }

$target = Join-Path $EquicordPath "src\userplugins\vesktopClaudeBridge"
New-Item -ItemType Directory -Force -Path $target | Out-Null

Get-ChildItem -Path $source -File | Where-Object { $_.Extension -in ".ts", ".tsx", ".css" } | ForEach-Object {
    Copy-Item $_.FullName -Destination $target -Force
    Write-Host "  $($_.Name)"
}

Write-Host "Installed to $target" -ForegroundColor Green

if ($Build) {
    # Stamped before anything runs, and backdated a couple of seconds because
    # filesystem and clock granularity do not have to agree - a file written in
    # the same second the build started must not read as older than it.
    $buildStarted = (Get-Date).AddSeconds(-2)

    Push-Location $EquicordPath
    try {
        # An out-of-sync node_modules is enough to make `pnpm build` stop and ask
        # a question, so this runs unconditionally rather than only on a fresh
        # clone. It is a no-op ("Already up to date") when the lockfile matches,
        # and the alternative is the failure mode this script is now guarded
        # against: a prompt nobody answers, an exit code of 0, and no build.
        Write-Host "Syncing Equicord deps..." -ForegroundColor Cyan
        Invoke-Pnpm install

        Write-Host "Building Equicord..." -ForegroundColor Cyan
        Invoke-Pnpm build
    } finally {
        Pop-Location
    }

    $distDir = Join-Path $EquicordPath "dist\equibop"
    Write-Host "Writing Vesktop aliases..." -ForegroundColor Cyan
    Set-VesktopAliases -DistDir $distDir -NewerThan $buildStarted

    Write-Host ""
    Write-Host "Built. Point Vesktop's Vencord Location at:" -ForegroundColor Green
    Write-Host "  $distDir" -ForegroundColor Green
    Write-Host "then restart Vesktop." -ForegroundColor Green
}
