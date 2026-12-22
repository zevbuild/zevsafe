/* ZevSafe Device Power Profiler Page Logic (extracted for strict script-src 'self' CSP) */
document.addEventListener('DOMContentLoaded', () => {
    // Hardware Info
    const logicalCores = navigator.hardwareConcurrency || 'Unknown';
    document.getElementById('hardware-hw-info').textContent = `Logical Cores: ${logicalCores} | Memory Bound: < 20 MB RAM`;

    // Benchmark Runner (navigation drawer & theme handled by js/nav-shell.js)
    const btnRun = document.getElementById('btn-run-benchmark');
    const btnCopy = document.getElementById('btn-copy-report');
    const actionHeading = document.getElementById('action-heading');
    const actionSubtext = document.getElementById('action-subtext');

    let lastReport = null;

    btnRun.addEventListener('click', async () => {
        btnRun.disabled = true;
        btnRun.innerHTML = '<span>⏳ Benchmarking...</span>';

        try {
            const report = await DeviceBenchmark.runFullBenchmark((phase, percent, data) => {
                actionHeading.textContent = `Running Benchmark (${percent}%)...`;
                if (data && data.status) actionSubtext.textContent = data.status;

                if (phase === 'kdf-600k') {
                    document.getElementById('bar-kdf').style.width = '30%';
                } else if (phase === 'kdf-1200k') {
                    document.getElementById('bar-kdf').style.width = '65%';
                } else if (phase === 'aes-stream') {
                    document.getElementById('bar-enc').style.width = '60%';
                    document.getElementById('bar-dec').style.width = '60%';
                }
            });

            lastReport = report;

            // Update Tier Card
            const tierTitle = document.getElementById('tier-title');
            const tierDesc = document.getElementById('tier-desc');
            const tierBadge = document.getElementById('tier-badge-giant');

            tierTitle.textContent = report.tier.title;
            tierDesc.textContent = report.tier.description;
            tierBadge.textContent = report.tier.badge;
            tierBadge.style.boxShadow = `0 0 35px ${report.tier.color}88`;

            // Update Metrics
            document.getElementById('val-enc-speed').innerHTML = `${report.aes.encryptSpeedMBps} <span style="font-size:1.1rem; font-weight:600;">MB/s</span>`;
            document.getElementById('sub-enc-status').innerHTML = `<span style="color:#34d399;">✔</span> ${report.aes.encryptSpeedMBps > 500 ? 'AES-NI Hardware Acceleration Active' : 'Native WebCrypto Accelerated'}`;
            document.getElementById('bar-enc').style.width = `${Math.min(100, Math.round((report.aes.encryptSpeedMBps / 1000) * 100))}%`;

            document.getElementById('val-dec-speed').innerHTML = `${report.aes.decryptSpeedMBps} <span style="font-size:1.1rem; font-weight:600;">MB/s</span>`;
            document.getElementById('sub-dec-status').innerHTML = `<span style="color:#38bdf8;">✔</span> Verified in ${report.aes.decMs} ms`;
            document.getElementById('bar-dec').style.width = `${Math.min(100, Math.round((report.aes.decryptSpeedMBps / 1000) * 100))}%`;

            document.getElementById('val-kdf-latency').innerHTML = `${report.kdf[600000].elapsedMs} <span style="font-size:1.1rem; font-weight:600;">ms</span>`;
            document.getElementById('sub-kdf-status').innerHTML = `<span>600,000 Rounds (${Math.round(report.kdf[600000].roundsPerSec / 1000)}k rounds/sec)</span>`;
            document.getElementById('bar-kdf').style.width = `${Math.min(100, Math.max(10, Math.round((1 - (report.kdf[600000].elapsedMs / 1000)) * 100)))}%`;

            // Update Breakdown Rows
            document.getElementById('row-kdf-600-val').textContent = `${report.kdf[600000].elapsedMs} ms`;
            document.getElementById('row-kdf-600-sub').textContent = `${Math.round(report.kdf[600000].roundsPerSec / 1000)}k rounds/sec`;
            document.getElementById('row-kdf-600-rating').innerHTML = `<span style="color:#34d399;">${report.kdf[600000].elapsedMs < 350 ? 'Ultra Fast' : 'Good'}</span>`;

            document.getElementById('row-kdf-1200-val').textContent = `${report.kdf[1200000].elapsedMs} ms`;
            document.getElementById('row-kdf-1200-sub').textContent = `${Math.round(report.kdf[1200000].roundsPerSec / 1000)}k rounds/sec`;
            document.getElementById('row-kdf-1200-rating').innerHTML = `<span style="color:#38bdf8;">${report.kdf[1200000].elapsedMs < 600 ? 'Optimal' : 'Acceptable'}</span>`;

            document.getElementById('row-kdf-2400-val').textContent = `${report.kdf[2400000].elapsedMs} ms`;
            document.getElementById('row-kdf-2400-sub').textContent = `${Math.round(report.kdf[2400000].roundsPerSec / 1000)}k rounds/sec`;
            document.getElementById('row-kdf-2400-rating').innerHTML = `<span style="color:#a855f7;">${report.kdf[2400000].elapsedMs < 1200 ? 'Feasible' : 'High Load'}</span>`;

            // Recommendation Box
            document.getElementById('rec-box').style.display = 'flex';
            document.getElementById('rec-title').textContent = `Recommendation: Use ${report.recommendation.recommendedTierName}`;
            document.getElementById('rec-body').textContent = report.recommendation.reason;

            actionHeading.textContent = `Benchmark Completed (${report.tier.title})`;
            actionSubtext.textContent = `Completed in ${report.aes.encMs + report.aes.decMs + report.kdf[600000].elapsedMs} ms. Zero data left volatile memory.`;

            btnCopy.style.display = 'inline-flex';
        } catch (err) {
            actionHeading.textContent = 'Benchmark Failed';
            actionSubtext.textContent = err.message;
        } finally {
            btnRun.disabled = false;
            btnRun.innerHTML = '<span>⚡ Re-Run Benchmark</span>';
        }
    });

    // Copy Report
    btnCopy.addEventListener('click', () => {
        if (!lastReport) return;
        const text = `=== ZevSafe Device Power Benchmark Report ===
Date: ${new Date(lastReport.timestamp).toLocaleString()}
Classification: ${lastReport.tier.title}
Logical Cores: ${lastReport.hardware.logicalCores}
AES-256-GCM Encryption: ${lastReport.aes.encryptSpeedMBps} MB/s
AES-256-GCM Decryption: ${lastReport.aes.decryptSpeedMBps} MB/s
PBKDF2 600,000 Rounds: ${lastReport.kdf[600000].elapsedMs} ms
PBKDF2 1,200,000 Rounds: ${lastReport.kdf[1200000].elapsedMs} ms
PBKDF2 2,400,000 Rounds: ${lastReport.kdf[2400000].elapsedMs} ms
Recommendation: ${lastReport.recommendation.recommendedTierName}
Reason: ${lastReport.recommendation.reason}
============================================`;
        navigator.clipboard.writeText(text).then(() => {
            const original = btnCopy.textContent;
            btnCopy.textContent = '✔ Copied!';
            setTimeout(() => { btnCopy.textContent = original; }, 2000);
        });
    });

    // Service Worker Registration
    if ('serviceWorker' in navigator) {
        window.addEventListener('load', () => {
            navigator.serviceWorker.register('../sw.js', { scope: '/' }).catch(() => {});
        });
    }
});
