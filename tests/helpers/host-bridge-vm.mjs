// Shared helper that executes the real src/renderer/host-bridge.js in a VM
// context without leaking polling timers or startup console noise.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const HOST_BRIDGE_SRC = readFileSync(new URL('../../src/renderer/host-bridge.js', import.meta.url), 'utf8');

export function installHostBridge(ctx) {
    const win = ctx.window || ctx;
    const hadSetInterval = Object.prototype.hasOwnProperty.call(ctx, 'setInterval');
    const hadClearInterval = Object.prototype.hasOwnProperty.call(ctx, 'clearInterval');
    const hadConsole = Object.prototype.hasOwnProperty.call(ctx, 'console');
    const prevSetInterval = ctx.setInterval;
    const prevClearInterval = ctx.clearInterval;
    const prevConsole = ctx.console;

    // Suppress HostBridge's pre-Tauri readiness poll so test timer queues and
    // Node's event loop never retain an unrelated interval.
    ctx.setInterval = () => 0;
    ctx.clearInterval = () => {};
    if (prevConsole) {
        ctx.console = {
            log() {},
            warn: typeof prevConsole.warn === 'function' ? prevConsole.warn.bind(prevConsole) : () => {},
            error: typeof prevConsole.error === 'function' ? prevConsole.error.bind(prevConsole) : () => {},
        };
    }
    try {
        vm.runInContext(HOST_BRIDGE_SRC, ctx, { filename: 'renderer/host-bridge.js' });
    } finally {
        if (hadSetInterval) ctx.setInterval = prevSetInterval;
        else delete ctx.setInterval;
        if (hadClearInterval) ctx.clearInterval = prevClearInterval;
        else delete ctx.clearInterval;
        if (hadConsole) ctx.console = prevConsole;
        else delete ctx.console;
    }
    return win.HostBridge;
}
