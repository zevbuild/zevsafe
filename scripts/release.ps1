<#
.SYNOPSIS
    Father-of-Main release script for ZevSafe.
.DESCRIPTION
    Validates branch sync with origin/main, runs pre-release audit gates,
    computes sequential vYYYY.MM.DD.N tag, synchronizes version.json, sw.js,
    CHANGELOG.md, index.html, veracrypt/index.html, change-log/index.html,
    README.md, and PROJECT_MEMORY.md, creates release commit + annotated tag,
    and pushes origin main <tag> atomically.
#>

[CmdletBinding()]
param(
    [string]$Message = '',
    [switch]$DryRun,
    [switch]$SkipAudit,
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\release-common.ps1')

function Main {
    $repoRoot = Get-RepoRoot -StartPath (Split-Path $PSScriptRoot -Parent)

    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Cyan
    Write-Host '  ZevSafe Father-of-Main Release Pipeline' -ForegroundColor Cyan
    Write-Host '===============================================================' -ForegroundColor Cyan

    # 1. Verify branch is main and not behind/diverged from origin/main
    $syncInfo = Assert-MainBranchSynced -RepoRoot $repoRoot
    Write-Host ("[git] Branch 'main' verified (ahead: {0}, behind: {1})." -f $syncInfo.Ahead, $syncInfo.Behind) -ForegroundColor Green

    # 2. Inspect working tree & local commits
    $statusRaw = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('status', '--short') -Capture
    $statusLines = @($statusRaw -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

    if ($statusLines.Count -gt 0) {
        Write-Host ''
        Write-Host '[git] Uncommitted working tree changes detected:' -ForegroundColor Yellow
        foreach ($line in $statusLines) {
            Write-Host "  $line" -ForegroundColor Gray
        }
        if (-not $Yes -and -not $DryRun) {
            if (-not (Confirm-ReleaseAction -Prompt 'Include these uncommitted changes in the release commit?')) {
                throw 'Release aborted by user.'
            }
        }
    }
    elseif ($syncInfo.Ahead -gt 0) {
        $aheadLog = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('log', '--oneline', 'origin/main..HEAD') -Capture
        Write-Host ''
        Write-Host "[git] Working tree is clean; $($syncInfo.Ahead) local commit(s) ahead of origin/main:" -ForegroundColor Cyan
        foreach ($line in ($aheadLog -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })) {
            Write-Host "  $line" -ForegroundColor Gray
        }
    }
    else {
        Write-Host '[git] Working tree is clean and local main matches origin/main.' -ForegroundColor Gray
    }

    # 3. Resolve release summary message
    $summary = $Message.Trim()
    if ([string]::IsNullOrWhiteSpace($summary)) {
        if ($Yes) {
            throw 'Release summary -Message is required when -Yes is specified.'
        }
        if ($DryRun) {
            $summary = '(dry-run release summary)'
            Write-Host "[info] No -Message provided for -DryRun; previewing with placeholder: $summary" -ForegroundColor Yellow
        }
        else {
            $inputMsg = Read-Host 'Enter release summary message'
            $summary = if ($null -eq $inputMsg) { '' } else { $inputMsg.Trim() }
            if ([string]::IsNullOrWhiteSpace($summary)) {
                throw 'Release summary message cannot be empty.'
            }
        }
    }

    # 4. Run pre-release audit gate unless -SkipAudit
    Write-Host ''
    if ($SkipAudit) {
        Write-Host '[audit] Skipping pre-release audit gate (-SkipAudit).' -ForegroundColor Yellow
    }
    else {
        Invoke-PreReleaseAudit -RepoRoot $repoRoot
    }

    # 5. Compute next sequential release tag and base HEAD SHA
    $nextTag = Get-NextReleaseTag -RepoRoot $repoRoot
    $baseHeadSha = (Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', 'HEAD') -Capture).Trim()
    $releaseDate = (Get-Date).ToString('yyyy-MM-dd')

    # 6. Display Release Plan
    Write-Host ''
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan
    Write-Host '  Release Plan' -ForegroundColor White
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan
    Write-Host "  Branch        : main"
    Write-Host "  New Tag       : $nextTag"
    Write-Host "  Base Commit   : $baseHeadSha"
    Write-Host "  Release Date  : $releaseDate"
    Write-Host "  Summary       : $summary"
    Write-Host "  Uncommitted   : $($statusLines.Count) item(s)"
    Write-Host "  Local Ahead   : $($syncInfo.Ahead) commit(s)"
    Write-Host '  Files Synced  : version.json, sw.js (if present), CHANGELOG.md, index.html, veracrypt/index.html, change-log/index.html, README.md, PROJECT_MEMORY.md'
    Write-Host "  Commit Msg    : [$nextTag] $summary"
    Write-Host "  Push Target   : origin main $nextTag"
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan

    # 7. Dry-run exit without mutations
    if ($DryRun) {
        Write-Host ''
        Write-Host '[DRY-RUN] Preview complete. No files were modified, and no Git commits, tags, or pushes were performed.' -ForegroundColor Yellow
        exit 0
    }

    # 8. Confirm before mutating files and pushing
    if (-not $Yes) {
        Write-Host ''
        if (-not (Confirm-ReleaseAction -Prompt "Proceed with release $nextTag and push to origin/main?")) {
            throw 'Release aborted by user.'
        }
    }

    # 9. Synchronize version.json, sw.js, CHANGELOG.md, and portal/doc version references
    Write-Host ''
    Update-VersionJson -RepoRoot $repoRoot -Tag $nextTag -Branch 'main' -Commit $baseHeadSha -Summary $summary
    Prepend-ChangelogEntry -RepoRoot $repoRoot -Tag $nextTag -Summary $summary -Date $releaseDate
    Sync-PortalVersionReferences -RepoRoot $repoRoot -Tag $nextTag -Summary $summary -Date $releaseDate
    $null = Sync-ServiceWorkerVersion -RepoRoot $repoRoot -Tag $nextTag

    # 10. Post-mutation SW & dist completeness verification
    Write-Host ''
    Invoke-NodeScript -RepoRoot $repoRoot -NodeArgs @('tools/build-sw.js', '--check') -Label 'Post-sync Service Worker check'
    Invoke-NodeScript -RepoRoot $repoRoot -NodeArgs @('tools/build-dist.js') -Label 'Post-sync production dist build'
    Invoke-NodeScript -RepoRoot $repoRoot -NodeArgs @('test/pwa/test-dist-completeness.js') -Label 'Post-sync distribution completeness check'

    # 11. Stage, commit, tag, and push atomically
    Write-Host ''
    $commitMessage = "[$nextTag] $summary"
    Write-Host '[git] Staging all release changes...' -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('add', '-A')

    Write-Host "[git] Creating release commit: $commitMessage" -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('commit', '-m', $commitMessage)

    Write-Host "[git] Creating annotated tag: $nextTag" -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('tag', '-a', $nextTag, '-m', $commitMessage)

    Write-Host "[git] Pushing origin main $nextTag..." -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('push', 'origin', 'main', $nextTag)

    $releaseSha = (Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', 'HEAD') -Capture).Trim()
    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Green
    Write-Host "  Release $nextTag published successfully!" -ForegroundColor Green
    Write-Host "  Release Commit : $releaseSha" -ForegroundColor Green
    Write-Host "  Base Commit    : $baseHeadSha" -ForegroundColor Green
    Write-Host '===============================================================' -ForegroundColor Green
}

try {
    Main
}
catch {
    Write-Host ''
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
