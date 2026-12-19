import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { lines, matches, nonce, pipeName, proof, write } from './wire.mjs';

const entry = fileURLToPath(new URL(
  '../../mcp/chrome-devtools/node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js',
  import.meta.url,
));
const protocolVersions = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']);
const pending = new Map();
const sockets = new Set();
let nextId = 1;
let backend;
let initialization;
let startupTimer;
let closing = false;

function reply(socket, id, result) {
  write(socket, { jsonrpc: '2.0', id, result });
}

function errorReply(socket, id, code, message) {
  write(socket, { jsonrpc: '2.0', id, error: { code, message } });
}

function startBackend() {
  initialization ??= new Promise((resolve, reject) => {
    backend = spawn(process.execPath, [entry, '--autoConnect', '--categoryExtensions', '--no-usage-statistics'], {
      stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    });
    startupTimer = setTimeout(() => {
      reject(new Error('Timed out initializing Chrome DevTools MCP'));
      stop(1);
    }, 20_000);
    const fail = error => {
      reject(error);
      if (!closing) stop(1);
    };
    backend.on('error', fail);
    backend.stdin.on('error', fail);
    backend.on('exit', (code, signal) => fail(new Error(`MCP backend exited (${code ?? signal})`)));
    lines(backend.stdout, message => {
      if (message.id === 0 && !message.method) {
        clearTimeout(startupTimer);
        if (!message.result?.protocolVersion) {
          fail(new Error(message.error?.message ?? 'Invalid MCP initialize response'));
          return;
        }
        write(backend.stdin, { jsonrpc: '2.0', method: 'notifications/initialized' });
        resolve(message.result);
        return;
      }
      handleBackend(message);
    }, fail);
    write(backend.stdin, {
      jsonrpc: '2.0', id: 0, method: 'initialize',
      params: {
        protocolVersion: '2025-11-25', capabilities: {},
        clientInfo: { name: 'codex-chrome-devtools-bridge', version: '1.0.0' },
      },
    });
  });
  return initialization;
}

function handleBackend(message) {
  if (!message.method) {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    request.client.requests.delete(request.id);
    write(request.client.socket, { ...message, id: request.id });
    return;
  }
  if (message.id !== undefined) {
    if (message.method === 'ping') reply(backend.stdin, message.id, {});
    else errorReply(backend.stdin, message.id, -32601, 'Client capability unavailable in shared MCP');
    return;
  }
  if (message.method === 'notifications/progress') {
    const request = pending.get(message.params?.progressToken);
    if (request?.progressToken !== undefined) {
      write(request.client.socket, {
        ...message, params: { ...message.params, progressToken: request.progressToken },
      });
    }
  } else if (message.method === 'notifications/tools/list_changed') {
    for (const client of sockets) {
      if (client.state === 'ready') write(client.socket, message);
    }
  }
}

function cancel(client, id, reason) {
  const backendId = client.requests.get(id);
  if (backendId === undefined) return;
  client.requests.delete(id);
  pending.delete(backendId);
  write(backend.stdin, {
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: backendId, reason },
  });
}

async function handleClient(client, message) {
  const { socket } = client;
  const { id, method, params } = message;
  const hasId = typeof id === 'string' || Number.isInteger(id);
  if (message.jsonrpc !== '2.0' || typeof method !== 'string') return;
  if (method === 'initialize' && hasId && client.state === 'authenticated') {
    if (typeof params?.protocolVersion !== 'string') {
      errorReply(socket, id, -32602, 'Missing protocol version');
      return;
    }
    client.state = 'initializing';
    const result = await startBackend();
    client.state = 'initialized';
    const version = protocolVersions.has(params.protocolVersion) ? params.protocolVersion : result.protocolVersion;
    reply(socket, id, { ...result, protocolVersion: version });
    return;
  }
  if (method === 'notifications/initialized' && !hasId && client.state === 'initialized') {
    client.state = 'ready';
    return;
  }
  if (method === 'initialize' || client.state !== 'ready') {
    if (hasId) errorReply(socket, id, -32600, 'Invalid MCP initialization state');
    return;
  }
  if (!hasId) {
    if (method === 'notifications/cancelled') cancel(client, params?.requestId, params?.reason);
    return;
  }
  if (client.requests.has(id)) {
    errorReply(socket, id, -32600, 'Request ID is already in use');
    return;
  }
  const backendId = nextId++;
  const progressToken = params?._meta?.progressToken;
  pending.set(backendId, { client, id, progressToken });
  client.requests.set(id, backendId);
  const rewritten = { ...message, id: backendId };
  if (progressToken !== undefined) {
    rewritten.params = { ...params, _meta: { ...params._meta, progressToken: backendId } };
  }
  write(backend.stdin, rewritten);
}

const server = createServer(socket => {
  if (closing) return socket.destroy();
  const client = { socket, state: 'new', requests: new Map() };
  sockets.add(client);
  const authTimeout = setTimeout(() => socket.destroy(), 5_000);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    clearTimeout(authTimeout);
    sockets.delete(client);
    for (const id of client.requests.keys()) cancel(client, id, 'Client disconnected');
  });
  lines(socket, message => {
    if (client.state === 'new') {
      if (message.type !== 'hello' || typeof message.nonce !== 'string' ||
          !/^[a-f0-9]{64}$/.test(message.nonce)) return socket.destroy();
      client.clientNonce = message.nonce;
      client.serverNonce = nonce();
      client.state = 'challenge';
      write(socket, {
        type: 'challenge', nonce: client.serverNonce,
        proof: proof('server', client.clientNonce, client.serverNonce),
      });
      return;
    }
    if (client.state === 'challenge') {
      if (message.type !== 'authenticate' ||
          !matches(message.proof, proof('client', client.clientNonce, client.serverNonce))) {
        return socket.destroy();
      }
      clearTimeout(authTimeout);
      client.state = 'authenticated';
      write(socket, { type: 'ready' });
      return;
    }
    if (client.state === 'authenticated' && message.type === 'status') {
      write(socket, {
        daemonPid: process.pid, backendPid: backend?.pid ?? null,
        readyClients: [...sockets].filter(peer => peer.state === 'ready').length,
      });
      socket.end();
      return;
    }
    if (client.state === 'authenticated' && message.type === 'stop') {
      stop(0, socket);
      return;
    }
    void handleClient(client, message).catch(error => errorReply(socket, message.id, -32603, error.message));
  }, () => socket.destroy());
});

function stop(code = 0, controlSocket) {
  if (closing) return;
  closing = true;
  process.exitCode = code;
  clearTimeout(startupTimer);
  for (const { socket } of sockets) {
    if (socket !== controlSocket) socket.destroy();
  }
  const finish = () => {
    server.close();
    if (controlSocket?.writable) controlSocket.end(`${JSON.stringify({ stopped: process.pid })}\n`);
  };
  if (!backend?.pid || backend.exitCode !== null || backend.signalCode !== null) {
    finish();
    return;
  }
  backend.stdin.end();
  const fallback = setTimeout(() => backend.kill(), 6_000);
  fallback.unref();
  backend.once('exit', () => {
    clearTimeout(fallback);
    finish();
  });
}

server.on('error', error => {
  if (error.code !== 'EADDRINUSE') {
    console.error(error.message);
    process.exitCode = 1;
  }
});
server.listen({ path: pipeName, readableAll: false, writableAll: false });
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
