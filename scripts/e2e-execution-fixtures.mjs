import { createServer } from 'node:net';

// Browser-side factories are serialized into the owned CDP page. They must
// stay self-contained and never replace the product broker or native gate.
export function createUiSshFixture(previousInvoke) {
  const prefix = 'e2e-ui-only-ticket:';
  const owners = new Map();
  const state = { calls: 0, prepares: 0, cancellations: 0 };
  state.invoke = (command, args) => {
    const profile = command === 'prepare-execution' ? args?.payload : args?.profile;
    if (command === 'prepare-execution' && profile?.host === 'stub.invalid') {
      if (args.kind !== 'ssh' || !args.owner?.startsWith('ssh:') || args.owner.length <= 4
          || profile.port !== 22 || profile.username !== 'e2e') {
        return Promise.reject(new Error('UI SSH fixture startup definition changed'));
      }
      const ticket = prefix + args.owner + ':' + (++state.prepares);
      owners.set(args.owner, { ticket, payload: JSON.stringify(profile), used: false });
      return Promise.resolve({ ticket });
    }
    if (command === 'cancel-execution' && owners.has(args?.owner)) {
      owners.get(args.owner).used = true;
      state.cancellations++;
      return Promise.resolve({ cancelled: true });
    }
    const fixtureTicket = typeof args?.executionTicket === 'string' && args.executionTicket.startsWith(prefix);
    if ((command === 'ssh-connect' && profile?.host === 'stub.invalid') || fixtureTicket) {
      const owner = owners.get(args?.executionOwner);
      if (command !== 'ssh-connect' || !owner || owner.used || owner.ticket !== args.executionTicket
          || args.executionOwner !== 'ssh:' + args.attemptId || owner.payload !== JSON.stringify(profile)) {
        return Promise.reject(new Error('UI SSH fixture ticket cannot reach a native command'));
      }
      owner.used = true;
      return Promise.resolve({ tabId: 'e2e-ssh-stub-' + (++state.calls) });
    }
    return previousInvoke(command, args);
  };
  return state;
}

export async function createSshFailureEndpoint() {
  const sockets = new Set();
  const state = { connections: 0, error: null };
  const server = createServer(socket => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    // No SSH banner, host key, or authentication handler is ever provided.
    socket.destroy();
  });
  server.on('error', error => { state.error = error.message; });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  let closing;
  return {
    host: '127.0.0.1', port: address.port, state,
    close() {
      return closing ||= new Promise((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close(error => error ? reject(error) : resolve());
      });
    },
  };
}
