// ZTerm - active SFTP transfer guard (pure logic, no DOM; browser global + CommonJS dual export)
//
// Single source of truth for classifying in-flight SFTP transfers, aggregating
// affected backend session IDs across single/split tabs, and formatting the
// confirmation prompts shared by tab/pane/window close and SSH reconnect paths.
(function installSftpTransferGuard(root) {
    'use strict';

    // A transfer counts as in-flight unless it has reached a terminal state.
    function isActiveTransfer(transfer) {
        return Boolean(
            transfer
            && typeof transfer === 'object'
            && !transfer.done
            && !transfer.cancelled
            && !transfer.failed
            && !transfer.error
        );
    }

    // Count active transfers across all sessions (when sessionIds is null or
    // undefined) or scoped to the non-empty string session IDs provided.
    function countActiveTransfers(transfers, sessionIds) {
        if (!Array.isArray(transfers) || transfers.length === 0) return 0;

        if (sessionIds === null || sessionIds === undefined) {
            let total = 0;
            for (let i = 0; i < transfers.length; i++) {
                if (isActiveTransfer(transfers[i])) total++;
            }
            return total;
        }

        const allowed = new Set();
        if (typeof sessionIds === 'string') {
            if (sessionIds.length > 0) allowed.add(sessionIds);
        } else if (typeof sessionIds === 'object' && typeof sessionIds[Symbol.iterator] === 'function') {
            for (const id of sessionIds) {
                if (typeof id === 'string' && id.length > 0) allowed.add(id);
            }
        }
        if (allowed.size === 0) return 0;

        let count = 0;
        for (let i = 0; i < transfers.length; i++) {
            const t = transfers[i];
            if (isActiveTransfer(t) && typeof t.tabId === 'string' && allowed.has(t.tabId)) {
                count++;
            }
        }
        return count;
    }

    // Collect deduplicated non-empty backend session IDs owned by the given tabs.
    // Split tabs store their sessions on leaf panes, resolved through getAllPanesFn.
    function collectTabSessionIds(tabs, getAllPanesFn) {
        if (!tabs) return [];
        const list = Array.isArray(tabs) ? tabs : [tabs];
        const ids = new Set();

        for (let i = 0; i < list.length; i++) {
            const tab = list[i];
            if (!tab || typeof tab !== 'object' || tab.type === 'settings') continue;
            if (tab.splitRoot) {
                if (typeof getAllPanesFn !== 'function') continue;
                const panes = getAllPanesFn(tab);
                if (!Array.isArray(panes)) continue;
                for (let j = 0; j < panes.length; j++) {
                    const pane = panes[j];
                    if (pane && !pane._closing && typeof pane.tabId === 'string' && pane.tabId.length > 0) {
                        ids.add(pane.tabId);
                    }
                }
            } else if (typeof tab.tabId === 'string' && tab.tabId.length > 0) {
                ids.add(tab.tabId);
            }
        }

        return Array.from(ids);
    }

    // Standard confirmation copy for closing tabs, panes, or the application
    // window while SFTP transfers are still running.
    function formatTransferCloseConfirm(count) {
        const active = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        return {
            message: '有 ' + active + ' 个传输正在进行，关闭后会被取消。确定关闭？',
            okText: '关闭',
        };
    }

    // Unified confirmation copy for reconnecting an SSH session (shared by the
    // SFTP subsystem-reload prompt and TabManager reconnect guards).
    function formatTransferReconnectConfirm(count, reason) {
        const active = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        const extra = typeof reason === 'string' ? reason : '';
        const consequence = active > 0
            ? '重连会断开当前终端会话，终端里正在运行的程序会被结束，且该会话上正在进行的 ' + active + ' 个 SFTP 传输会被取消。'
            : '重连会断开当前终端会话，终端里正在运行的程序会被结束。';
        return {
            message: consequence + extra + '确定重连？',
            okText: '重连',
        };
    }

    const api = {
        isActiveTransfer,
        countActiveTransfers,
        collectTabSessionIds,
        formatTransferCloseConfirm,
        formatTransferReconnectConfirm,
    };

    root.SftpTransferGuard = api;
    if (root.window && root.window !== root) root.window.SftpTransferGuard = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
