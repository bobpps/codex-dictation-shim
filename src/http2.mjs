import { connect } from 'node:http2';

// Only the small response surface used by transcribe(), not a general fetch replacement.
// HTTPS upstreams require h2. Plain HTTP remains useful for local HTTP/1 test providers.
export function upstreamFetch(url, options) {
  return new URL(url).protocol === 'https:' ? http2Fetch(url, options) : fetch(url, options);
}

function transportError(code = 'ERR_HTTP2_TRANSPORT') {
  // Native header errors can include credentials. Expose only a bounded code.
  const safeCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
    ? code : 'ERR_HTTP2_TRANSPORT';
  const error = new Error('HTTP/2 transport failed');
  error.code = safeCode;
  error.cause = { code: safeCode };
  return error;
}

export async function http2Fetch(url, options) {
  // Request owns FormData escaping and boundary generation on every supported Node version.
  const request = new Request(url, options);
  const body = Buffer.from(await request.arrayBuffer());
  const target = new URL(request.url);
  const signal = options.signal;
  if (signal?.aborted) throw transportError('ABORT_ERR');

  return new Promise((resolve, reject) => {
    let session, stream, done = false, receivedHeaders = false, ended = false;
    let expectedLength = null, size = 0;
    const chunks = [];
    // Always resolves, so a failure before text() is called cannot be an unhandled rejection.
    let settleBody;
    const bodyResult = new Promise(resolveBody => { settleBody = resolveBody; });
    const finish = error => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', abort);
      if (error) {
        if (!receivedHeaders) reject(error);
        settleBody({ error });
      } else {
        settleBody({ raw: Buffer.concat(chunks).toString('utf8') });
      }
      stream?.destroy();
      session?.destroy();
    };
    const abort = () => finish(transportError('ABORT_ERR'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      session = connect(target.origin);
      session.on('error', error => finish(transportError(error.code)));
      session.on('close', () => { if (!done) finish(transportError('ERR_HTTP2_SESSION_CLOSED')); });
      session.on('connect', () => {
        if (done) return;
        try {
          if (target.protocol === 'https:' && session.alpnProtocol !== 'h2') {
            finish(transportError('ERR_HTTP2_ALPN_REQUIRED'));
            return;
          }
          stream = session.request({
            ':method': request.method,
            ':path': target.pathname + target.search,
            ...Object.fromEntries(request.headers),
            'content-length': String(body.length),
            'accept-encoding': 'identity',
          });
          stream.on('error', error => finish(transportError(error.code)));
          stream.on('aborted', () => finish(transportError('ERR_HTTP2_STREAM_ABORTED')));
          stream.on('close', () => {
            // RST_STREAM can arrive with an end event before rstCode is updated.
            // Wait for close before accepting a complete-looking response body.
            finish(!ended || !receivedHeaders || stream.rstCode !== 0 ||
              (expectedLength !== null && expectedLength !== size)
              ? transportError('ERR_HTTP2_INCOMPLETE_RESPONSE') : null);
          });
          stream.on('response', incoming => {
            try {
              const headers = new Headers();
              for (const [name, value] of Object.entries(incoming)) {
                if (!name.startsWith(':') && value !== undefined) headers.set(name, String(value));
              }
              const status = incoming[':status'];
              if (!Number.isInteger(status)) throw transportError('ERR_HTTP2_INVALID_STATUS');
              const length = headers.get('content-length');
              if (length !== null && /^\d+$/.test(length)) expectedLength = Number(length);
              receivedHeaders = true;
              resolve({
                status, ok: status >= 200 && status < 300, headers,
                async text() {
                  const result = await bodyResult;
                  if (result.error) throw result.error;
                  return result.raw;
                },
              });
              const encoding = headers.get('content-encoding');
              if (encoding && encoding.toLowerCase() !== 'identity') {
                finish(transportError('ERR_HTTP2_UNEXPECTED_ENCODING'));
              }
            } catch (error) {
              finish(transportError(error.code));
            }
          });
          stream.on('data', chunk => {
            size += chunk.length;
            if (size > 8 * 1024 * 1024) { finish(transportError('ERR_HTTP2_RESPONSE_TOO_LARGE')); return; }
            chunks.push(chunk);
          });
          stream.on('end', () => { ended = true; });
          stream.end(body);
        } catch (error) {
          finish(transportError(error.code));
        }
      });
    } catch (error) {
      finish(transportError(error.code));
    }
  });
}
