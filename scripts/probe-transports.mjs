#!/usr/bin/env node
// Four bounded requests with synthetic silence; no recordings or session cookies.
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:http2';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { readAuth } from '../src/auth.mjs';

const TIMEOUT = 20_000;
const LIMIT = 2 * 1024 * 1024;
const DESKTOP_UA = 'CodexBrowser Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';

function multipart() {
  const wav = Buffer.alloc(44 + 32000); // One second, 16 kHz, mono PCM16 silence.
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(32000, 40);
  const boundary = `----codex-transcribe-${randomUUID()}`;
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="synthetic.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      wav, Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}

function attempt(url, protocol, headers, body) {
  return new Promise(resolve => {
    const started = Date.now();
    let session, req, response, done = false, bytes = 0, status = null, contentType = null, challenge = false;
    let negotiatedProtocol = null;
    const finish = outcome => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      response?.destroy(); req?.destroy(); session?.destroy();
      resolve({ protocol, negotiatedProtocol, outcome, status, contentType, challenge, bytes, elapsedMs: Date.now() - started });
    };
    const timer = setTimeout(() => finish('timeout'), TIMEOUT);
    const readHeaders = (code, h) => {
      status = Number(code) || null;
      // Only known media types are emitted; arbitrary upstream values stay private.
      contentType = String(h['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!['text/html', 'application/json', 'text/plain'].includes(contentType)) contentType = 'other';
      challenge = h['cf-mitigated'] === 'challenge';
    };
    const readBody = stream => {
      response = stream;
      stream.on('data', chunk => { bytes += chunk.length; if (bytes > LIMIT) finish('body-limit'); });
      stream.on('end', () => finish('response'));
      stream.on('error', () => finish('transport-error'));
    };
    try {
      if (protocol === 'HTTP/2') {
        session = connect(url.origin);
        session.on('error', () => finish('transport-error'));
        session.on('connect', () => {
          negotiatedProtocol = session.alpnProtocol;
          if (negotiatedProtocol !== 'h2') { finish('http2-not-negotiated'); return; }
          req = session.request({ ':method': 'POST', ':path': url.pathname + url.search, ...headers });
          req.on('response', h => readHeaders(h[':status'], h));
          readBody(req);
          req.end(body);
        });
      } else {
        req = httpsRequest(url, { method: 'POST', headers, agent: false, ALPNProtocols: ['http/1.1'] }, res => {
          negotiatedProtocol = res.httpVersion;
          readHeaders(res.statusCode, res.headers);
          readBody(res);
        });
        req.on('error', () => finish('transport-error'));
        req.end(body);
      }
    } catch {
      finish('request-setup-error'); // Native errors may quote authorization headers.
    }
  });
}

try {
  const config = loadConfig(process.env, { dotEnvPath: join(dirname(fileURLToPath(import.meta.url)), '..', '.env') });
  const url = new URL(config.transcribeUrl);
  if (url.origin !== 'https://chatgpt.com' || url.pathname !== '/backend-api/transcribe' || url.search || url.username || url.password) {
    throw new Error('This probe only targets the known production transcription URL.');
  }
  const { body, contentType } = multipart();
  for (const protocol of ['HTTP/1.1', 'HTTP/2']) {
    for (const headerProfile of ['shim', 'desktop-observed']) {
      const auth = await readAuth({ codexHome: config.codexHome });
      const headers = {
        authorization: `Bearer ${auth.accessToken}`,
        originator: headerProfile === 'shim' ? config.originator : 'Codex Desktop',
        'user-agent': headerProfile === 'shim' ? config.userAgent : DESKTOP_UA,
        accept: 'application/json',
        'content-type': contentType,
        'content-length': String(body.length),
      };
      if (auth.accountId !== null) headers['chatgpt-account-id'] = auth.accountId;
      console.log(JSON.stringify({ headerProfile, ...(await attempt(url, protocol, headers, body)) }));
    }
  }
} catch {
  console.error('Probe setup failed. Check configuration and CLI authentication; private error details withheld.');
  process.exitCode = 1;
}
