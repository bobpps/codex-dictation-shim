import assert from 'node:assert/strict';
import { createServer, createSecureServer, constants } from 'node:http2';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';
import { transcribe } from '../src/codex.mjs';
import { http2Fetch } from '../src/http2.mjs';

const BASE = {
  audio: Buffer.from('RIFFsynthetic'), accessToken: 'fake-token', accountId: 'fake-account',
  originator: 'test', userAgent: 'test', timeoutMs: 2000, fetchImpl: http2Fetch,
};

async function withServer(handle, run) {
  const sessions = new Set();
  const server = createServer();
  server.on('session', session => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', (stream, headers) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => handle(stream, headers, Buffer.concat(chunks)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/transcribe`);
  } finally {
    for (const session of sessions) session.destroy();
    await new Promise(resolve => server.close(resolve));
  }
}

it('sends actual HTTP/2 multipart bytes and reads the transcription envelope', async () => {
  let sent;
  await withServer((stream, headers, body) => {
    sent = { headers, body };
    stream.respond({ ':status': 200, 'content-type': 'application/json', 'x-oai-request-id': 'req-test' });
    stream.end(JSON.stringify({ text: 'synthetic result' }));
  }, async url => {
    const result = await transcribe({ ...BASE, url, filename: 'test.wav', language: 'ru' });
    assert.equal(result.text, 'synthetic result');
    assert.equal(result.requestId, 'req-test');
  });
  assert.equal(sent.headers[':method'], 'POST');
  assert.equal(sent.headers.authorization, 'Bearer fake-token');
  assert.equal(sent.headers['chatgpt-account-id'], 'fake-account');
  assert.equal(Number(sent.headers['content-length']), sent.body.length);
  assert.equal(sent.headers['accept-encoding'], 'identity');
  assert.match(sent.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.ok(sent.body.includes(BASE.audio));
  assert.match(sent.body.toString(), /name="language"\r\n\r\nru/);
});

it('keeps HTTP/2 error bodies redacted and returns the Handy fallback status', async () => {
  await withServer(stream => {
    stream.respond({ ':status': 403, 'content-type': 'text/html', 'cf-mitigated': 'challenge' });
    stream.end('PRIVATE_RESPONSE');
  }, async url => {
    await assert.rejects(transcribe({ ...BASE, url }), error => {
      assert.equal(error.status, 502);
      assert.match(error.hint, /Cloudflare/);
      assert.doesNotMatch(error.detail, /PRIVATE_RESPONSE/);
      return true;
    });
  });
});

for (const headersFirst of [false, true]) {
  it(`aborts HTTP/2 when ${headersFirst ? 'the body' : 'headers'} stall`, async () => {
    await withServer(stream => {
      if (headersFirst) {
        stream.respond({ ':status': 200 });
        stream.write('{');
      }
    }, async url => {
      const started = Date.now();
      await assert.rejects(transcribe({ ...BASE, url, timeoutMs: 150 }), error => {
        assert.equal(error.status, 504);
        assert.match(error.message, headersFirst ? /did not finish its body/ : /did not answer/);
        return true;
      });
      assert.ok(Date.now() - started < 2000);
    });
  });
}

it('rejects a reset stream even if it started with valid-looking JSON', async () => {
  await withServer(stream => {
    stream.respond({ ':status': 200 });
    stream.write('{"text":"partial"}');
    stream.on('error', error => assert.equal(error.code, 'ERR_HTTP2_STREAM_ERROR'));
    stream.close(constants.NGHTTP2_INTERNAL_ERROR);
  }, async url => {
    await assert.rejects(transcribe({ ...BASE, url }), error => {
      assert.equal(error.status, 502);
      return true;
    });
  });
});

it('does not expose a malformed credential in HTTP/2 setup errors', async () => {
  let requests = 0;
  await withServer(() => { requests++; }, async url => {
    await assert.rejects(transcribe({ ...BASE, url, accessToken: 'SECRET\nTOKEN' }), error => {
      assert.equal(error.status, 502);
      assert.doesNotMatch(error.detail, /SECRET|TOKEN/);
      return true;
    });
  });
  assert.equal(requests, 0);
});

it('refuses unexpected compression instead of parsing compressed bytes as text', async () => {
  await withServer(stream => {
    stream.respond({ ':status': 200, 'content-encoding': 'gzip' });
    stream.end('private bytes');
  }, async url => {
    await assert.rejects(transcribe({ ...BASE, url }), error => {
      assert.equal(error.status, 502);
      assert.match(error.detail, /ERR_HTTP2_UNEXPECTED_ENCODING/);
      assert.doesNotMatch(error.detail, /private bytes/);
      return true;
    });
  });
});

it('uses h2 by default for HTTPS and preserves certificate verification', async () => {
  const certPath = fileURLToPath(new URL('./fixtures/localhost-cert.pem', import.meta.url));
  const server = createSecureServer({
    cert: await readFile(certPath),
    key: await readFile(new URL('./fixtures/localhost-key.pem', import.meta.url)),
  });
  let negotiated = null;
  const sessions = new Set();
  server.on('session', session => {
    sessions.add(session);
    session.on('close', () => sessions.delete(session));
  });
  server.on('stream', stream => {
    negotiated = stream.session.alpnProtocol;
    stream.resume();
    stream.on('end', () => {
      stream.respond({ ':status': 200, 'content-type': 'application/json' });
      stream.end('{"text":"synthetic tls result"}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `https://127.0.0.1:${server.address().port}/transcribe`;
  try {
    await assert.rejects(transcribe({ ...BASE, fetchImpl: undefined, url }), error => {
      assert.equal(error.status, 502);
      assert.match(error.detail, /CERT|SELF_SIGNED/);
      return true;
    });
    // Node reads extra trust roots at process startup. A real child process tests
    // the production HTTPS path without replacing fetch or disabling TLS checks.
    const code = `import {transcribe} from ${JSON.stringify(new URL('../src/codex.mjs', import.meta.url).href)};
      const result = await transcribe({...${JSON.stringify({ ...BASE, audio: undefined, fetchImpl: undefined, url })},audio:Buffer.from('RIFFsynthetic')});
      console.log(JSON.stringify({status:result.status,length:result.text.length}));`;
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath }, windowsHide: true, timeout: 10000,
    });
    assert.deepEqual(JSON.parse(stdout), { status: 200, length: 20 });
    assert.equal(negotiated, 'h2');
  } finally {
    for (const session of sessions) session.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});
