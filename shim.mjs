import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { lines, matches, nonce, pipeName, proof, write } from './wire.mjs';

function connect() {
  return new Promise((resolve, reject) => {
    const socket = createConnection(pipeName);
    const clientNonce = nonce();
    let phase = 'connecting';
    let onMessage;
    const timeout = setTimeout(() => socket.destroy(new Error('Chrome MCP bridge handshake timed out')), 5_000);
    socket.on('error', reject);
    socket.once('close', () => {
      clearTimeout(timeout);
      if (phase !== 'ready') reject(new Error('Chrome MCP bridge closed during handshake'));
    });
    socket.once('connect', () => {
      phase = 'hello';
      write(socket, { type: 'hello', nonce: clientNonce });
    });
    lines(socket, message => {
      if (phase === 'hello' && message.type === 'challenge' &&
          typeof message.nonce === 'string' && /^[a-f0-9]{64}$/.test(message.nonce) &&
          matches(message.proof, proof('server', clientNonce, message.nonce))) {
        phase = 'authenticating';
        write(socket, { type: 'authenticate', proof: proof('client', clientNonce, message.nonce) });
      } else if (phase === 'authenticating' && message.type === 'ready') {
        phase = 'ready';
        clearTimeout(timeout);
        resolve({ socket, receive: handler => { onMessage = handler; } });
      } else if (phase === 'ready') {
        onMessage?.(message);
      } else {
        socket.destroy(new Error('Chrome MCP bridge authentication failed'));
      }
    }, error => socket.destroy(error));
  });
}

function notRunning(error) {
  return error.code === 'ENOENT' || error.code === 'ECONNREFUSED';
}

async function connectOrStart() {
  try {
    return await connect();
  } catch (error) {
    if (!notRunning(error)) throw error;
  }
  const daemon = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
  const child = spawn(process.execPath, [daemon], { detached: true, windowsHide: true, stdio: 'ignore' });
  const started = new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  await started;
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      return await connect();
    } catch (error) {
      if (!notRunning(error) || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}

async function main() {
  const command = process.argv[2];
  if (command === '--status' || command === '--stop') {
    const { socket, receive } = await connect();
    const timeout = setTimeout(() => socket.destroy(new Error('Bridge control timed out')), 10_000);
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Bridge closed before responding')));
      receive(message => {
        write(process.stdout, message);
        resolve();
      });
      write(socket, { type: command.slice(2) });
    }).finally(() => {
      clearTimeout(timeout);
      socket.end();
    });
    return;
  }
  if (command !== undefined) throw new Error('Expected --status, --stop, or no arguments');
  const { socket, receive } = await connectOrStart();
  receive(message => write(process.stdout, message));
  const input = lines(process.stdin, message => write(socket, message), error => {
    console.error(`Chrome MCP bridge ignored invalid stdin: ${error.message}`);
  });
  let inputClosed = false;
  input.once('close', () => {
    inputClosed = true;
    socket.end();
  });
  socket.once('close', () => {
    if (!inputClosed) {
      process.exitCode = 1;
      console.error('Chrome MCP bridge connection closed');
    }
    input.close();
    process.stdin.pause();
  });
}

try {
  await main();
} catch (error) {
  console.error(`Chrome MCP bridge: ${error.message}`);
  process.exitCode = 1;
}
