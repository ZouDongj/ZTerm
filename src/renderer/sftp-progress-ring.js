// ZTerm - pure aggregate progress state for the titlebar SFTP transfer ring.
// Zero DOM coupling: dual-exported for renderer globals (window.SftpProgressRing)
// and Node CommonJS unit tests.
(function (root) {
    'use strict';

    const _nodeTransferGuard = (typeof module !== 'undefined' && module.exports && typeof require === 'function')
        ? require('./sftp-transfer-guard.js')
        : null;

    function toNonNegativeBytes(value) {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function isActiveTransfer(transfer) {
        const guard = (root && root.SftpTransferGuard)
            || (typeof SftpTransferGuard !== 'undefined' ? SftpTransferGuard : null)
            || _nodeTransferGuard;
        if (!guard || typeof guard.isActiveTransfer !== 'function') {
            throw new Error('SftpTransferGuard.isActiveTransfer is unavailable; load sftp-transfer-guard.js first');
        }
        return guard.isActiveTransfer(transfer);
    }

    function computeTransferRingState(transfers, opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const list = Array.isArray(transfers) ? transfers : [];
        const active = list.filter(isActiveTransfer);

        if (active.length === 0) {
            if (options.justCompleted) {
                return {
                    mode: 'complete',
                    activeCount: 0,
                    percent: 100,
                    transferredBytes: 0,
                    totalBytes: 0,
                    ariaValueText: '传输已完成',
                    tooltip: '传输任务（已完成）',
                };
            }
            return {
                mode: 'idle',
                activeCount: 0,
                percent: 0,
                transferredBytes: 0,
                totalBytes: 0,
                ariaValueText: '',
                tooltip: '传输任务',
            };
        }

        const completedBytes = toNonNegativeBytes(options.batchCompletedBytes);
        let knownActiveTransferred = 0;
        let knownActiveTotal = 0;
        let hasUnknownTotal = false;

        for (let i = 0; i < active.length; i++) {
            const item = active[i];
            const rawTransferred = toNonNegativeBytes(item.transferred);
            const rawTotal = toNonNegativeBytes(item.total);
            if (rawTotal > 0) {
                // Clamp growing files so a single transfer never exceeds 100%.
                const effectiveTotal = Math.max(rawTotal, rawTransferred);
                knownActiveTransferred += rawTransferred;
                knownActiveTotal += effectiveTotal;
            } else {
                hasUnknownTotal = true;
            }
        }

        if (knownActiveTotal === 0) {
            return {
                mode: 'indeterminate',
                activeCount: active.length,
                percent: null,
                transferredBytes: 0,
                totalBytes: 0,
                ariaValueText: '正在传输 ' + active.length + ' 个任务',
                tooltip: '传输任务（进行中 ' + active.length + '）',
            };
        }

        const aggregateTotal = completedBytes + knownActiveTotal;
        const aggregateTransferred = completedBytes + knownActiveTransferred;

        const ratio = Math.max(0, Math.min(1, aggregateTransferred / aggregateTotal));
        let percent = Math.round(ratio * 100);
        // Never show 100% while bytes remain or an unknown-size transfer is still active.
        if (hasUnknownTotal || aggregateTransferred < aggregateTotal) {
            percent = Math.min(99, percent);
        }

        return {
            mode: 'determinate',
            activeCount: active.length,
            percent,
            transferredBytes: aggregateTransferred,
            totalBytes: aggregateTotal,
            ariaValueText: '传输总进度 ' + percent + '%（进行中 ' + active.length + ' 个）',
            tooltip: '传输任务（进行中 ' + active.length + ' · ' + percent + '%）',
        };
    }

    const api = {
        isActiveTransfer,
        computeTransferRingState,
    };

    if (root) root.SftpProgressRing = api;
    if (typeof window !== 'undefined' && window && window !== root) {
        window.SftpProgressRing = api;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
