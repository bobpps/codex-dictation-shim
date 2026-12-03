import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseNetLog, summarizeNetLog } from '../scripts/read-desktop-netlog.mjs';

it('recovers complete events in an unfinalized capture and labels the result incomplete', () => {
  const complete = '{"constants":{},"events":[{"source":{"id":1,"type":2}}]}';
  assert.equal(parseNetLog(complete).incomplete, false);
  const partial = parseNetLog(complete.slice(0, -2) + ',\n');
  assert.equal(partial.incomplete, true);
  assert.equal(partial.log.events.length, 1);
  assert.throws(() => parseNetLog('{"events":[{"private":"SECRET'), error => {
    assert.doesNotMatch(error.message, /SECRET/);
    return true;
  });
});

it('reports dictation statuses without leaking query strings, headers, or speech', () => {
  const source = { id: 1, type: 2 };
  const result = summarizeNetLog({ constants: { logEventTypes: { HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 7 } }, events: [
    { source, params: { url: 'https://chatgpt.com/backend-api/transcribe?token=SECRET#PRIVATE' } },
    { source, type: 7, params: { headers: ['HTTP/1.1 200 OK', 'Authorization: SECRET'], body: 'PRIVATE' } },
    { source: { id: 2, type: 2 }, params: { url: 'https://chatgpt.com/private/SECRET' } },
  ] });
  assert.deepEqual(result.requests, [{ url: 'https://chatgpt.com/backend-api/transcribe', statuses: [200], netErrors: [] }]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PRIVATE|Authorization/);
});

it('does not attribute a redirected or unrelated source response to dictation', () => {
  const source = { id: 1, type: 2 };
  const result = summarizeNetLog({ events: [
    { source, params: { url: 'wss://chatgpt.com/backend-api/dictation/stream' } },
    { source: { id: 1, type: 3 }, type: 'READ_RESPONSE_HEADERS', params: { headers: ['HTTP/1.1 200 OK'] } },
    { source, params: { net_error: -7 } },
    { source, params: { url: 'https://example.com/' } },
    { source, type: 'READ_RESPONSE_HEADERS', params: { headers: ['HTTP/1.1 200 OK'] } },
  ] });
  assert.deepEqual(result.requests[0].statuses, []);
  assert.deepEqual(result.requests[0].netErrors, [-7]);
});
