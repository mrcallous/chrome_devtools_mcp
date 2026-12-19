import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const key = readFileSync(new URL('./pipe.key', import.meta.url));
export const pipeName = `\\\\.\\pipe\\codex-chrome-devtools-${proof('pipe')}`;
export const nonce = () => randomBytes(32).toString('hex');

export function proof(role, client = '', server = '') {
  return createHmac('sha256', key).update(`${role}:${client}:${server}`).digest('hex');
}

export function matches(value, expected) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) &&
    timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'));
}

export function write(stream, message) {
  if (stream.writable) stream.write(`${JSON.stringify(message)}\n`);
}

export function lines(input, handler, onInvalid) {
  return createInterface({ input, crlfDelay: Infinity }).on('error', onInvalid).on('line', line => {
    try {
      const message = JSON.parse(line);
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new Error('Expected a JSON object');
      }
      handler(message);
    } catch (error) {
      onInvalid(error);
    }
  });
}
