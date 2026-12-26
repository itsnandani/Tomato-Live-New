/**
 * Frontend live order tracking SSE fallback tests.
 * Tests the real ESM module `frontend/src/services/orderTracking.js` in Node
 * (matching the repo pattern in rider-heartbeat-dispatch.test.js and rider-offers-delivery.test.js)
 * plus static wiring verification on `OrderTracker.jsx`.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const TRACKING_MODULE_URL = pathToFileURL(
  path.resolve(__dirname, '../../frontend/src/services/orderTracking.js')
).href;

describe('Frontend orderTracking SSE fallback (ESM)', () => {
  test('parses SSE chunks, deduplicates handoff events, handles auth headers, backoff reconnect, fatal status stop, and cleanup', () => {
    const script = `
      import assert from 'node:assert/strict';
      import {
        parseSseChunk,
        createEventDeduper,
        startSseOrderStream,
        createOrderTrackingController,
      } from ${JSON.stringify(TRACKING_MODULE_URL)};

      // 1. parseSseChunk handles CRLF, heartbeats, multi-line data, JSON, and partial trailing chunk
      const parsed1 = parseSseChunk(
        ': heartbeat\\r\\n\\r\\n' +
        'event: snapshot\\r\\ndata: {"orderId":"o1","status":"ASSIGNED"}\\r\\n\\r\\n' +
        'event: order:rider_location\\ndata: {"orderId":"o1","latitude":22.458,"longitude":88.17}\\n\\n' +
        'event: order:eta_updated\\ndata: {"orderId":"o1"'
      );
      assert.equal(parsed1.events.length, 2);
      assert.equal(parsed1.events[0].event, 'snapshot');
      assert.deepEqual(parsed1.events[0].data, { orderId: 'o1', status: 'ASSIGNED' });
      assert.equal(parsed1.events[1].event, 'order:rider_location');
      assert.equal(parsed1.remainder, 'event: order:eta_updated\\ndata: {"orderId":"o1"');

      const parsed2 = parseSseChunk(parsed1.remainder + ',"eta":{"etaMinutes":12}}\\n\\n');
      assert.equal(parsed2.events.length, 1);
      assert.equal(parsed2.events[0].event, 'order:eta_updated');
      assert.equal(parsed2.events[0].data.eta.etaMinutes, 12);
      assert.equal(parsed2.remainder, '');

      // 2. Time-windowed deduplicator suppresses duplicates within window and allows after expiry
      let fakeNow = 1000;
      const deduper = createEventDeduper({ windowMs: 4000, nowFn: () => fakeNow });
      const locPayload = { orderId: 'o1', latitude: 22.458, longitude: 88.17, recordedAt: 't1' };
      assert.equal(deduper.isDuplicate('order:rider_location', locPayload), false);
      fakeNow = 2500;
      assert.equal(deduper.isDuplicate('order:rider_location', locPayload), true);
      fakeNow = 5500;
      assert.equal(deduper.isDuplicate('order:rider_location', locPayload), false);

      // 3. startSseOrderStream sends Authorization Bearer header, streams events, reconnects on drop,
      //    and cleans up AbortController + retry timer idempotently on stop().
      const encoder = new TextEncoder();
      const fetchCalls = [];
      const sseEvents = [];
      const sseErrors = [];
      const scheduledDelays = [];
      let openCount = 0;
      let retryFn = null;
      let timerCleared = 0;
      let abortedCount = 0;

      const makeStreamResponse = (chunks) => ({
        ok: true,
        status: 200,
        body: {
          getReader() {
            let idx = 0;
            return {
              async read() {
                if (idx >= chunks.length) return { done: true, value: undefined };
                const value = encoder.encode(chunks[idx]);
                idx += 1;
                return { done: false, value };
              },
              async cancel() {},
            };
          },
        },
      });

      const fakeFetch = async (url, init) => {
        fetchCalls.push({ url, headers: init.headers });
        init.signal.addEventListener('abort', () => { abortedCount += 1; });
        if (fetchCalls.length === 1) {
          return makeStreamResponse([
            ': heartbeat\\n\\n',
            'event: snapshot\\ndata: {"orderId":"ord-1","status":"PICKED_UP"}\\n\\n',
            'event: order:rider_location\\ndata: {"orderId":"ord-1","latitude":22.45,"longitude":88.17,"recordedAt":"r1"}\\n\\n',
          ]);
        }
        return { ok: false, status: 503, body: null };
      };

      const stopStream = startSseOrderStream({
        url: 'https://example.test/api/orders/ord-1/track',
        token: 'jwt-test-token',
        fetchFn: fakeFetch,
        onOpen: () => { openCount += 1; },
        onEvent: (evt, data) => sseEvents.push({ evt, data }),
        onError: (err) => sseErrors.push(err.status || err.message),
        setTimeoutFn: (fn, ms) => {
          scheduledDelays.push(ms);
          retryFn = fn;
          return 99;
        },
        clearTimeoutFn: (id) => {
          assert.equal(id, 99);
          timerCleared += 1;
        },
        retryBaseMs: 1000,
        retryMaxMs: 8000,
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].headers.Authorization, 'Bearer jwt-test-token');
      assert.equal(fetchCalls[0].headers.Accept, 'text/event-stream');
      assert.equal(openCount, 1);
      assert.equal(sseEvents.length, 2);
      assert.equal(sseEvents[0].evt, 'snapshot');
      assert.equal(sseEvents[1].evt, 'order:rider_location');
      // Stream ended cleanly -> scheduled 1000ms reconnect
      assert.deepEqual(scheduledDelays, [1000]);

      // Trigger retry #1 -> gets 503 -> backs off (1000ms * 2^0 = 1000ms after reset, then next is 2000ms)
      retryFn();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fetchCalls.length, 2);
      assert.equal(sseErrors[0], 503);
      assert.equal(scheduledDelays.length, 2);
      assert.equal(scheduledDelays[1], 2000);

      // Idempotent stop clears pending timer and aborts active controller
      stopStream();
      stopStream();
      assert.equal(timerCleared, 1);
      assert.equal(abortedCount >= 1, true);

      // 4. Fatal HTTP statuses (401/403/404) stop retrying immediately and invoke onFatalError
      for (const status of [401, 403, 404]) {
        let fatalRetries = 0;
        const fatalErrors = [];
        let fatalCallbackCount = 0;
        startSseOrderStream({
          url: 'https://example.test/api/orders/ord-1/track',
          token: 'bad-token',
          fetchFn: async () => ({ ok: false, status, body: null }),
          onError: (err) => fatalErrors.push(err.status),
          onFatalError: (err) => {
            assert.equal(err.status, status);
            assert.equal(err.message.includes('bad-token'), false);
            fatalCallbackCount += 1;
          },
          setTimeoutFn: () => { fatalRetries += 1; return 1; },
        });
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(fatalErrors, [status]);
        assert.equal(fatalCallbackCount, 1);
        assert.equal(fatalRetries, 0);
      }

      // 4b. Controller transitions sse-connecting -> sse-error on fatal SSE, does not reopen on repeated disconnect,
      //     recovers cleanly when Socket.IO reconnects, and cleans up idempotently.
      const fatalListeners = new Map();
      const fatalEmitted = [];
      const fatalSocket = {
        connected: false,
        emit: (evt, payload) => fatalEmitted.push({ evt, payload }),
        on: (evt, fn) => {
          if (!fatalListeners.has(evt)) fatalListeners.set(evt, new Set());
          fatalListeners.get(evt).add(fn);
        },
        off: (evt, fn) => fatalListeners.get(evt)?.delete(fn),
      };
      const emitFatalSock = (evt, payload) => {
        for (const fn of [...(fatalListeners.get(evt) || [])]) fn(payload);
      };
      const fatalTransports = [];
      const fatalEvents = [];
      let fatalSseStarts = 0;
      let fatalSseStops = 0;
      const stopFatalCtrl = createOrderTrackingController({
        orderId: 'ord-fatal',
        socket: fatalSocket,
        getUrl: () => 'https://example.test/api/orders/ord-fatal/track',
        getToken: () => 'secret-jwt-value',
        onTransportChange: (t) => fatalTransports.push(t),
        onEvent: (evt, data) => fatalEvents.push({ evt, data }),
        startSseFn: (opts) => {
          fatalSseStarts += 1;
          const err = new Error('SSE stream failed (403)');
          err.status = 403;
          opts.onError(err);
          opts.onFatalError(err);
          return () => { fatalSseStops += 1; };
        },
      });
      assert.deepEqual(fatalTransports, ['sse-connecting', 'sse-error']);
      assert.equal(fatalSseStarts, 1);
      // Repeated disconnect must not restart the fatal SSE stream
      emitFatalSock('disconnect', 'io client disconnect');
      assert.equal(fatalSseStarts, 1);
      // Socket.IO reconnect still recovers normally and clears fatal stream handle
      fatalSocket.connected = true;
      emitFatalSock('connect');
      assert.equal(fatalSseStops, 1);
      assert.equal(fatalTransports[fatalTransports.length - 1], 'socket');
      assert.equal(fatalEvents[fatalEvents.length - 1].evt, 'transport:recovered');
      // Idempotent cleanup removes listeners and leaves room
      stopFatalCtrl();
      stopFatalCtrl();
      assert.deepEqual(fatalEmitted[fatalEmitted.length - 1], { evt: 'order:leave', payload: { orderId: 'ord-fatal' } });
      for (const set of fatalListeners.values()) {
        assert.equal(set.size, 0);
      }

      // 5. Controller: Socket.IO primary -> disconnect opens SSE -> handoff dedup -> reconnect closes SSE -> cleanup
      const listeners = new Map();
      const emitted = [];
      const fakeSocket = {
        connected: true,
        emit: (evt, payload) => emitted.push({ evt, payload }),
        on: (evt, fn) => {
          if (!listeners.has(evt)) listeners.set(evt, new Set());
          listeners.get(evt).add(fn);
        },
        off: (evt, fn) => {
          listeners.get(evt)?.delete(fn);
        },
      };
      const emitSock = (evt, payload) => {
        for (const fn of [...(listeners.get(evt) || [])]) fn(payload);
      };

      let sseStarted = 0;
      let sseStopped = 0;
      let sseOpts = null;
      const received = [];
      const transports = [];

      const stopCtrl = createOrderTrackingController({
        orderId: 'ord-1',
        socket: fakeSocket,
        getUrl: () => 'https://example.test/api/orders/ord-1/track',
        getToken: () => 'jwt-abc',
        onTransportChange: (t) => transports.push(t),
        onEvent: (event, data) => received.push({ event, data }),
        startSseFn: (opts) => {
          sseStarted += 1;
          sseOpts = opts;
          opts.onOpen();
          return () => { sseStopped += 1; };
        },
      });

      // Primary is Socket.IO; SSE must NOT start while connected
      assert.equal(sseStarted, 0);
      assert.deepEqual(transports, ['socket']);
      assert.deepEqual(emitted[0], { evt: 'order:join', payload: { orderId: 'ord-1' } });

      // Socket delivers location update; rejects wrong orderId, missing orderId, null, primitive, and array payloads
      const loc1 = { orderId: 'ord-1', latitude: 22.458, longitude: 88.17, recordedAt: 'ts1' };
      emitSock('order:rider_location', { orderId: 'other-order', latitude: 1, longitude: 1 });
      emitSock('order:rider_location', { latitude: 22.458, longitude: 88.17 });
      emitSock('order:rider_location', null);
      emitSock('order:rider_location', 'not-an-object');
      emitSock('order:rider_location', []);
      emitSock('order:rider_location', { orderId: 123, latitude: 22.458, longitude: 88.17 });
      emitSock('order:rider_location', loc1);
      assert.equal(received.length, 1);

      // Socket disconnects -> SSE starts automatically
      fakeSocket.connected = false;
      emitSock('disconnect', 'transport close');
      assert.equal(sseStarted, 1);
      assert.equal(transports[transports.length - 1], 'sse');

      // SSE also rejects null / missing / wrong orderId payloads
      sseOpts.onEvent('order:status_updated', null);
      sseOpts.onEvent('order:status_updated', { status: 'DELIVERED' });
      sseOpts.onEvent('order:status_updated', { orderId: 'other-order', status: 'DELIVERED' });
      sseOpts.onEvent('order:status_updated', { orderId: '', status: 'DELIVERED' });
      assert.equal(received.length, 1);

      // Duplicate event arriving over SSE during handoff is suppressed
      sseOpts.onEvent('order:rider_location', loc1);
      assert.equal(received.length, 1);

      // Fresh event over SSE is delivered
      sseOpts.onEvent('order:status_updated', { orderId: 'ord-1', status: 'OUT_FOR_DELIVERY', note: 'en route' });
      assert.equal(received.length, 2);
      assert.equal(received[1].event, 'order:status_updated');

      // Socket reconnects -> SSE stops immediately, rejoins room, emits transport:recovered
      fakeSocket.connected = true;
      emitSock('connect');
      assert.equal(sseStopped, 1);
      assert.equal(transports[transports.length - 1], 'socket');
      assert.equal(received[received.length - 1].event, 'transport:recovered');

      // connect_error while disconnected opens SSE again
      fakeSocket.connected = false;
      emitSock('connect_error', new Error('network down'));
      assert.equal(sseStarted, 2);

      // Unmount cleanup stops SSE, leaves room, and removes all socket listeners idempotently
      stopCtrl();
      stopCtrl();
      assert.equal(sseStopped, 2);
      assert.deepEqual(emitted[emitted.length - 1], { evt: 'order:leave', payload: { orderId: 'ord-1' } });
      for (const set of listeners.values()) {
        assert.equal(set.size, 0);
      }

      // 6. Null socket immediately activates SSE fallback
      let nullSocketSseStarted = 0;
      const stopNullCtrl = createOrderTrackingController({
        orderId: 'ord-2',
        socket: null,
        getUrl: () => 'https://example.test/api/orders/ord-2/track',
        getToken: () => 'jwt-xyz',
        startSseFn: (opts) => {
          nullSocketSseStarted += 1;
          opts.onOpen();
          return () => {};
        },
      });
      assert.equal(nullSocketSseStarted, 1);
      stopNullCtrl();

      console.log('ORDER_TRACKING_FALLBACK_ESM_OK');
    `;

    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', script],
      { encoding: 'utf8', timeout: 10000 }
    );
    if (result.status !== 0) {
      throw new Error(`ESM tracking test failed:\\n${result.stderr}\\n${result.stdout}`);
    }
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ORDER_TRACKING_FALLBACK_ESM_OK');
  });

  test('OrderTracker.jsx wires createOrderTrackingController with authenticated SSE track URL and cleanup', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../frontend/src/components/OrderTracker.jsx'),
      'utf8'
    );
    expect(src).toContain('createOrderTrackingController');
    expect(src).toContain('/api/orders/${orderId}/track');
    expect(src).toContain('getApiBase');
    expect(src).toContain('getToken');
    expect(src).toContain('Live via Socket.IO');
    expect(src).toContain('Live via SSE fallback');
    expect(src).toContain('sse-error');
    expect(src).toContain('Live updates paused — refresh to retry');
    // Must not pass JWT in query string or use unauthenticated window.EventSource
    expect(src).not.toContain('new EventSource');
    expect(src).not.toContain('?token=');
  });
});
