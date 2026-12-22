<#
.SYNOPSIS
    Safe forward-only rollback script for ZevSafe (Father-of-Main).
.DESCRIPTION
    Restores site files to a chosen historical release tag without rewriting
    Git history (no git reset --hard or git push --force). Preserves governance
    directories (scripts/, .githooks/, .agents/) and full CHANGELOG.md history,
    creates a new forward release tag vYYYY.MM.DD.N, runs pre-release audit
    gates, and pushes origin main <tag> atomically.
#>

[CmdletBinding()]
param(
    [string]$ToTag = '',
    [string]$Message = '',
    [switch]$DryRun,
    [switch]$SkipAudit,
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\release-common.ps1')

function Test-PreservedRelPath {
    param([string]$RelPath)

    $norm = ($RelPath -replace '\\', '/').TrimStart('./')
    if ($norm -eq 'CHANGELOG.md') { return $true }
    if ($norm -eq 'scripts' -or $norm.StartsWith('scripts/')) { return $true }
    if ($norm -eq '.githooks' -or $norm.StartsWith('.githooks/')) { return $true }
    if ($norm -eq '.agents' -or $norm.StartsWith('.agents/')) { return $true }
    return $false
}

function Get-TagCatalog {
    param([string]$RepoRoot)

    $raw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @(
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname:short)|%(creatordate:short)|%(objectname:short)|%(contents:subject)',
        'refs/tags'
    ) -Capture

    $entries = New-Object 'System.Collections.Generic.List[object]'
    foreach ($line in ($raw -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line -split '\|', 4
        if ($parts.Count -lt 4) { continue }
        $tagName = $parts[0].Trim()
        $isFather = ($tagName -match '^v\d{4}\.\d{2}\.\d{2}\.\d+$')
        [void]$entries.Add([PSCustomObject]@{
            Tag      = $tagName
            Date     = $parts[1].Trim()
            ShortSha = $parts[2].Trim()
            Subject  = $parts[3].Trim()
            IsFather = $isFather
        })
    }

    # Prefer sequential vYYYY.MM.DD.N tags first, then legacy tags
    $ordered = New-Object 'System.Collections.Generic.List[object]'
    foreach ($e in $entries) {
        if ($e.IsFather) { [void]$ordered.Add($e) }
    }
    foreach ($e in $entries) {
        if (-not $e.IsFather) { [void]$ordered.Add($e) }
    }
    return $ordered.ToArray()
}

function Select-RollbackTagInteractive {
    param([object[]]$Tags)

    if ($null -eq $Tags -or $Tags.Count -eq 0) {
        throw 'No tags found in repository to roll back to.'
    }

    $displayLimit = [Math]::Min($Tags.Count, 25)
    Write-Host ''
    Write-Host 'Available release tags (most recent first):' -ForegroundColor Cyan
    for ($i = 0; $i -lt $displayLimit; $i++) {
        $item = $Tags[$i]
        $num = $i + 1
        $kind = if ($item.IsFather) { 'release' } else { 'legacy ' }
        Write-Host ("  [{0,2}] {1,-18} ({2}) {3}  {4}  {5}" -f $num, $item.Tag, $kind, $item.Date, $item.ShortSha, $item.Subject)
    }
    if ($Tags.Count -gt $displayLimit) {
        Write-Host ("  ... and {0} older tag(s). You may type any exact tag name directly." -f ($Tags.Count - $displayLimit)) -ForegroundColor Gray
    }

    Write-Host ''
    $selection = (Read-Host 'Select tag number or enter exact tag name').Trim()
    if ([string]::IsNullOrWhiteSpace($selection)) {
        throw 'No rollback tag selected.'
    }

    $parsedIndex = 0
    if ([int]::TryParse($selection, [ref]$parsedIndex)) {
        if ($parsedIndex -lt 1 -or $parsedIndex -gt $displayLimit) {
            throw "Invalid selection '$selection'. Choose 1..$displayLimit or enter a tag name."
        }
        return $Tags[$parsedIndex - 1].Tag
    }

    return $selection
}

function Remove-EmptyParentDirs {
    param(
        [string]$FilePath,
        [string]$RepoRoot
    )

    $rootFull = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/')
    $dir = Split-Path $FilePath -Parent
    while (-not [string]::IsNullOrWhiteSpace($dir)) {
        $dirFull = [System.IO.Path]::GetFullPath($dir).TrimEnd('\', '/')
        if ($dirFull -eq $rootFull -or $dirFull.Length -le $rootFull.Length) {
            break
        }
        $leaf = Split-Path $dirFull -Leaf
        if ($leaf -in @('.git', 'scripts', '.githooks', '.agents')) {
            break
        }
        if (-not (Test-Path -LiteralPath $dirFull)) {
            $dir = Split-Path $dirFull -Parent
            continue
        }
        $children = @(Get-ChildItem -LiteralPath $dirFull -Force)
        if ($children.Count -eq 0) {
            Remove-Item -LiteralPath $dirFull -Force
            $dir = Split-Path $dirFull -Parent
        }
        else {
            break
        }
    }
}

function Main {
    $repoRoot = Get-RepoRoot -StartPath (Split-Path $PSScriptRoot -Parent)

    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Cyan
    Write-Host '  ZevSafe Safe Forward-Only Rollback Pipeline' -ForegroundColor Cyan
    Write-Host '===============================================================' -ForegroundColor Cyan

    # 1. Verify main branch sync
    $syncInfo = Assert-MainBranchSynced -RepoRoot $repoRoot
    Write-Host ("[git] Branch 'main' verified (ahead: {0}, behind: {1})." -f $syncInfo.Ahead, $syncInfo.Behind) -ForegroundColor Green

    # 2. Require clean working tree
    $dirtyRaw = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('status', '--porcelain') -Capture
    if (-not [string]::IsNullOrWhiteSpace($dirtyRaw)) {
        throw "Working tree is not clean. Commit or stash local changes before running rollback:`n$($dirtyRaw.Trim())"
    }

    # 3. Resolve target rollback tag
    $resolvedTag = $ToTag.Trim()
    if ([string]::IsNullOrWhiteSpace($resolvedTag)) {
        if ($Yes) {
            throw 'Target tag -ToTag is required when -Yes is specified.'
        }
        $allTags = Get-TagCatalog -RepoRoot $repoRoot
        $resolvedTag = Select-RollbackTagInteractive -Tags $allTags
    }

    $tagRefCheck = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', '--verify', "refs/tags/$resolvedTag") -Capture -AllowFailure
    if ([string]::IsNullOrWhiteSpace($tagRefCheck)) {
        throw "Tag '$resolvedTag' does not exist locally or on origin."
    }

    $targetCommit = (Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', "$resolvedTag^{commit}") -Capture).Trim()
    $baseHeadSha = (Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', 'HEAD') -Capture).Trim()

    # 4. Resolve rollback summary message
    $reason = $Message.Trim()
    if ([string]::IsNullOrWhiteSpace($reason)) {
        $defaultReason = "Restore production state to $resolvedTag"
        if ($Yes -or $DryRun) {
            $reason = $defaultReason
        }
        else {
            $inputReason = Read-Host "Enter rollback reason [$defaultReason]"
            $reason = if ([string]::IsNullOrWhiteSpace($inputReason)) { $defaultReason } else { $inputReason.Trim() }
        }
    }

    # 5. Compute next forward tag and inspect file diff
    $nextTag = Get-NextReleaseTag -RepoRoot $repoRoot
    $rollbackDate = (Get-Date).ToString('yyyy-MM-dd')
    $fullSummary = "Rollback to ${resolvedTag}: $reason"

    $headFilesRaw = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('-c', 'core.quotepath=false', 'ls-files') -Capture
    $targetFilesRaw = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', $targetCommit) -Capture

    $targetSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)
    foreach ($f in ($targetFilesRaw -split "`r?`n")) {
        $trimmed = $f.Trim()
        if (-not [string]::IsNullOrEmpty($trimmed)) {
            [void]$targetSet.Add($trimmed)
        }
    }

    $filesToDelete = New-Object 'System.Collections.Generic.List[string]'
    foreach ($f in ($headFilesRaw -split "`r?`n")) {
        $trimmed = $f.Trim()
        if ([string]::IsNullOrEmpty($trimmed)) { continue }
        if (Test-PreservedRelPath -RelPath $trimmed) { continue }
        if (-not $targetSet.Contains($trimmed)) {
            [void]$filesToDelete.Add($trimmed)
        }
    }

    $diffRaw = Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('-c', 'core.quotepath=false', 'diff', '--name-status', 'HEAD', $targetCommit) -Capture
    $diffLines = @($diffRaw -split "`r?`n" | Where-Object {
        if ([string]::IsNullOrWhiteSpace($_)) { return $false }
        $cols = $_ -split "`t"
        if ($cols.Count -ge 2) {
            return -not (Test-PreservedRelPath -RelPath $cols[$cols.Count - 1])
        }
        return $true
    })

    # 6. Show Rollback Plan
    Write-Host ''
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan
    Write-Host '  Forward Rollback Plan' -ForegroundColor White
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan
    Write-Host "  Target Tag    : $resolvedTag ($targetCommit)"
    Write-Host "  New Forward   : $nextTag"
    Write-Host "  Base HEAD     : $baseHeadSha"
    Write-Host "  Preserved     : scripts/, .githooks/, CHANGELOG.md, .agents/"
    Write-Host "  Files Changed : $($diffLines.Count) file(s) vs $resolvedTag"
    Write-Host "  Files Removed : $($filesToDelete.Count) tracked file(s) absent in $resolvedTag"
    Write-Host "  Commit Msg    : [$nextTag] $fullSummary"
    Write-Host "  Push Target   : origin main $nextTag"
    Write-Host '---------------------------------------------------------------' -ForegroundColor DarkCyan

    if ($diffLines.Count -gt 0) {
        Write-Host '  Diff preview (first 30):' -ForegroundColor Gray
        $limit = [Math]::Min($diffLines.Count, 30)
        for ($i = 0; $i -lt $limit; $i++) {
            Write-Host "    $($diffLines[$i])" -ForegroundColor Gray
        }
        if ($diffLines.Count -gt $limit) {
            Write-Host "    ... and $($diffLines.Count - $limit) more file(s)." -ForegroundColor Gray
        }
    }

    # 7. Dry-run exit
    if ($DryRun) {
        Write-Host ''
        Write-Host '[DRY-RUN] Preview complete. No files were modified, and no Git commits, tags, or pushes were performed.' -ForegroundColor Yellow
        exit 0
    }

    # 8. Confirm rollback
    if (-not $Yes) {
        Write-Host ''
        if (-not (Confirm-ReleaseAction -Prompt "Proceed with forward rollback to $resolvedTag (published as $nextTag)?")) {
            throw 'Rollback aborted by user.'
        }
    }

    # 9. Snapshot preserved paths, delete removed tracked files, checkout target tree, restore preserved paths
    $preservedItems = @('scripts', '.githooks', 'CHANGELOG.md', '.agents')
    $backupDir = Join-Path ([System.IO.Path]::GetTempPath()) ('zevsafe-rollback-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

    try {
        Write-Host ''
        Write-Host '[rollback] Backing up preserved governance paths...' -ForegroundColor Cyan
        foreach ($item in $preservedItems) {
            $src = Join-Path $repoRoot $item
            if (Test-Path -LiteralPath $src) {
                $dst = Join-Path $backupDir $item
                Copy-Item -LiteralPath $src -Destination $dst -Recurse -Force
            }
        }

        if ($filesToDelete.Count -gt 0) {
            Write-Host "[rollback] Removing $($filesToDelete.Count) tracked file(s) absent in $resolvedTag..." -ForegroundColor Cyan
            foreach ($rel in $filesToDelete) {
                $full = Join-Path $repoRoot ($rel -replace '/', '\')
                if (Test-Path -LiteralPath $full) {
                    Remove-Item -LiteralPath $full -Force
                    Remove-EmptyParentDirs -FilePath $full -RepoRoot $repoRoot
                }
            }
        }

        Write-Host "[rollback] Checking out site files from $resolvedTag..." -ForegroundColor Cyan
        Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('checkout', $targetCommit, '--', '.')

        Write-Host '[rollback] Restoring preserved governance paths and CHANGELOG.md...' -ForegroundColor Cyan
        foreach ($item in $preservedItems) {
            $dst = Join-Path $repoRoot $item
            $bak = Join-Path $backupDir $item
            if (Test-Path -LiteralPath $dst) {
                Remove-Item -LiteralPath $dst -Recurse -Force
            }
            if (Test-Path -LiteralPath $bak) {
                Copy-Item -LiteralPath $bak -Destination $dst -Recurse -Force
            }
        }
    }
    finally {
        if (Test-Path -LiteralPath $backupDir) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    # 10. Regenerate version.json, sync sw.js + build-sw.js, prepend CHANGELOG.md, sync portal/doc version references
    Write-Host ''
    Update-VersionJson -RepoRoot $repoRoot -Tag $nextTag -Branch 'main' -Commit $baseHeadSha -Summary $fullSummary
    Prepend-ChangelogEntry -RepoRoot $repoRoot -Tag $nextTag -Summary $fullSummary -Date $rollbackDate
    Sync-PortalVersionReferences -RepoRoot $repoRoot -Tag $nextTag -Summary $fullSummary -Date $rollbackDate
    $null = Sync-ServiceWorkerVersion -RepoRoot $repoRoot -Tag $nextTag

    # 11. Run audit gate unless -SkipAudit
    Write-Host ''
    if ($SkipAudit) {
        Write-Host '[audit] Skipping pre-release audit gate (-SkipAudit).' -ForegroundColor Yellow
    }
    else {
        Invoke-PreReleaseAudit -RepoRoot $repoRoot -AllowMissingTools
    }

    # 12. Commit, tag, and push atomically
    Write-Host ''
    $commitMessage = "[$nextTag] $fullSummary"
    Write-Host '[git] Staging rollback changes...' -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('add', '-A')

    Write-Host "[git] Creating forward rollback commit: $commitMessage" -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('commit', '-m', $commitMessage)

    Write-Host "[git] Creating annotated tag: $nextTag" -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('tag', '-a', $nextTag, '-m', $commitMessage)

    Write-Host "[git] Pushing origin main $nextTag..." -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('push', 'origin', 'main', $nextTag)

    $rollbackSha = (Invoke-Git -WorkingDirectory $repoRoot -GitArgs @('rev-parse', 'HEAD') -Capture).Trim()
    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Green
    Write-Host "  Forward rollback to $resolvedTag published as $nextTag!" -ForegroundColor Green
    Write-Host "  Release Commit : $rollbackSha" -ForegroundColor Green
    Write-Host "  Restored Tree  : $resolvedTag ($targetCommit)" -ForegroundColor Green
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
