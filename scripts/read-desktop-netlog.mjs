import { readFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const ROUTES = new Set(['/backend-api/transcribe', '/backend-api/dictation/stream']);

export function parseNetLog(raw) {
  try {
    return { log: JSON.parse(raw), incomplete: false };
  } catch {
    // Chromium may leave the events array open on exit. Recover only a file
    // ending at a complete event boundary; never guess missing event contents.
    const prefix = raw.trimEnd().replace(/,$/, '');
    try {
      const log = JSON.parse(prefix + ']}');
      if (!Array.isArray(log.events)) throw new Error('Missing events.');
      return { log, incomplete: true };
    } catch {
      throw new Error('Network capture is not complete JSON or recoverable at an event boundary.');
    }
  }
}

function endpoint(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (!['https:', 'wss:'].includes(url.protocol) || url.hostname !== 'chatgpt.com' ||
        url.port || !ROUTES.has(url.pathname)) return null;
    // Never print userinfo, query parameters, fragments, or arbitrary paths.
    return `${url.protocol}//chatgpt.com${url.pathname}`;
  } catch {
    // Untrusted captured URLs are not exceptions worth exposing to the terminal.
    return null;
  }
}

export function summarizeNetLog(log) {
  if (!log || !Array.isArray(log.events)) throw new Error('Unsupported network log structure.');
  const types = new Map(Object.entries(log.constants?.logEventTypes ?? {}).map(([k, v]) => [v, k]));
  const current = new Map();
  const requests = [];
  for (const event of log.events) {
    if (!Number.isSafeInteger(event.source?.id) || !Number.isSafeInteger(event.source?.type)) continue;
    const key = `${event.source.type}:${event.source.id}`;
    const params = event.params ?? {};
    if (typeof params.url === 'string') {
      const url = endpoint(params.url);
      if (!url) { current.delete(key); continue; }
      let request = current.get(key);
      if (!request || request.url !== url) {
        request = { url, statuses: [], netErrors: [] };
        current.set(key, request);
        requests.push(request);
      }
    }
    const request = current.get(key);
    if (!request) continue;
    const type = typeof event.type === 'string' ? event.type : types.get(event.type);
    // Status lines only from response-header events; request headers can contain credentials.
    if (typeof type === 'string' && /(?:READ_RESPONSE_HEADERS|RECV_HEADERS|RESPONSE_HEADERS)/.test(type)) {
      const headers = Array.isArray(params.headers) ? params.headers :
        typeof params.headers === 'string' ? params.headers.split(/\r?\n/) : [];
      for (const header of headers) {
        if (typeof header !== 'string') continue;
        const match = header.match(/^(?:HTTP\/[\d.]+\s+|:status:\s*)([1-5]\d\d)(?:\s|$)/);
        if (match && !request.statuses.includes(Number(match[1]))) request.statuses.push(Number(match[1]));
      }
    }
    if (Number.isSafeInteger(params.net_error) && params.net_error < 0 && params.net_error >= -10000 &&
        !request.netErrors.includes(params.net_error)) request.netErrors.push(params.net_error);
  }
  return {
    requests,
    note: 'Only known dictation routes and same-source status/error codes are shown. Missing status is not success. ' +
      'A WebSocket 101 confirms the handshake only, not transcription. Other routes and event sources are omitted.',
  };
}

async function main() {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('Missing file.');
    if ((await stat(file)).size > 128 * 1024 * 1024) throw new Error('Capture too large.');
    const raw = await readFile(file, 'utf8');
    const { log, incomplete } = parseNetLog(raw);
    console.log(JSON.stringify({ incomplete, ...summarizeNetLog(log) }, null, 2));
    if (incomplete) console.error('Capture was not finalized. Only complete recorded events are reported; later events may be missing.');
  } catch {
    // JSON parser and filesystem errors can quote private content or paths.
    console.error('Cannot summarize capture: check the file exists, the app has fully exited, and the capture is valid JSON under 128 MiB. Raw details withheld.');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
