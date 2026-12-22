/* End-to-end sync test with mocked Eitaa/Bale transports and an in-memory KV.
 * Run:  python3 tools/ref_gen.py && node --test tests/sync.test.mjs */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as W from '../worker/worker.js';

const ref = JSON.parse(readFileSync('/tmp/eitaa_ref.json', 'utf8'));

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function concatBytes(parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/* build an upload.file TL response with a given payload */
function encUploadFileResponse(payload) {
  const w = new W.TlWriter(64 + payload.length);
  w.u32(ref.ids.uploadFile);
  w.u32(ref.ids.storageFileJpeg);
  w.i32(5);
  w.tlBytes(payload);
  return w.out();
}

function mockEnv(seed) {
  const store = new Map(Object.entries(seed || {}));
  return {
    MIRROR: {
      async get(key, type) {
        const v = store.get(key);
        if (v === undefined) return null;
        if (type === 'arrayBuffer') return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
        return typeof v === 'string' ? v : new TextDecoder().decode(v);
      },
      async put(key, value) {
        store.set(key, typeof value === 'string' ? value : new Uint8Array(value));
      },
      async delete(key) {
        store.delete(key);
      },
    },
    _store: store,
  };
}

function baseState() {
  return {
    pinHash: 'x',
    session: { token: 'TOK', imei: 'IMEI', phone: '989121234567' },
    baleToken: '123:ABC',
    channels: [
      {
        id: 'c1',
        eitaa: '@testchan',
        bale: '@balechan',
        resolved: { kind: 'channel', id: '1', access_hash: '999' },
        title: 'Test Channel',
      },
    ],
    chunkSize: 1048576,
    adminChat: '',
  };
}

let eitaaQueue = [];
let baleCalls = [];
const origFetch = globalThis.fetch;

function installFetch() {
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (/eitaa\.(ir|com)/.test(u)) {
      if (!eitaaQueue.length) throw new Error('unexpected Eitaa call: ' + u);
      let item = eitaaQueue.shift();
      if (item instanceof Error) throw item;
      if (typeof item === 'function') item = await item(); // gated/slow response
      return new Response(item, { status: 200 });
    }
    if (u.includes('tapi.bale.ai')) {
      const method = u.split('/').pop();
      const bodyBytes = opts && opts.body ? new Uint8Array(await new Response(opts.body).arrayBuffer()) : new Uint8Array(0);
      baleCalls.push({ method, body: bodyBytes });
      const result = method === 'sendMediaGroup'
        ? Array.from({ length: 10 }, (_, i) => ({ message_id: 100 + i }))
        : { message_id: 1 };
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    throw new Error('unexpected fetch: ' + u);
  };
}

beforeEach(() => {
  eitaaQueue = [];
  baleCalls = [];
  installFetch();
});
afterEach(() => {
  globalThis.fetch = origFetch;
});

function parseMultipart(bodyBytes) {
  let s = '';
  for (const b of bodyBytes) s += String.fromCharCode(b); // strict latin1
  const fields = {};
  for (const m of s.matchAll(/name="([^"]+)"\r\n\r\n([^\r]*)/g)) {
    if (m[1] !== 'photo' && m[1] !== 'video' && m[1] !== 'document' && m[1] !== 'animation') {
      fields[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
    }
  }
  const fm = s.match(/name="(photo|video|document|animation)"; filename="([^"]+)"/);
  // find the file payload: after the file part header, before the closing boundary
  let fileSize = 0;
  let fileName = null;
  if (fm) {
    fileName = fm[2];
    const headEnd = s.indexOf('\r\n\r\n', fm.index) + 4;
    const closeIdx = s.lastIndexOf('\r\n--');
    fileSize = closeIdx - headEnd;
  }
  return { fields, fileName, fileSize };
}

/* full multipart parser: all fields + all file parts (name, filename, bytes) */
function parseMultipartAll(bodyBytes) {
  let s = '';
  for (const b of bodyBytes) s += String.fromCharCode(b); // strict latin1
  const fields = {};
  for (const m of s.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) {
    fields[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
  }
  const files = [];
  for (const m of s.matchAll(/name="([^"]+)"; filename="([^"]*)"/g)) {
    const headEnd = s.indexOf('\r\n\r\n', m.index) + 4;
    const closeIdx = s.indexOf('\r\n--', headEnd);
    files.push({ name: m[1], filename: m[2], size: closeIdx - headEnd, bytes: bodyBytes.subarray(headEnd, closeIdx) });
  }
  return { fields, files };
}

test('mirror tick: text + photo arrive in Bale, cursor advances', async () => {
  const env = mockEnv({ 'cfg:state': JSON.stringify(baseState()) });
  eitaaQueue = [
    hexToBytes(ref.responses.messages), // getHistory → 2 messages
    encUploadFileResponse(new Uint8Array(12345).fill(7)), // photo chunk
  ];
  const r = await W.runTick(env, {});
  assert.ok(r && r.notes, 'tick runs');
  assert.equal(baleCalls.length, 2);

  assert.equal(baleCalls[0].method, 'sendMessage');
  const textBody = new TextDecoder().decode(baleCalls[0].body);
  assert.ok(textBody.includes('"chat_id":"@balechan"'), 'sent to bale channel');
  assert.ok(textBody.includes('سلام'), 'text content');

  assert.equal(baleCalls[1].method, 'sendPhoto');
  const mp = parseMultipart(baleCalls[1].body);
  assert.equal(mp.fields.chat_id, '@balechan');
  assert.equal(mp.fields.caption, 'کپشن');
  assert.equal(mp.fileSize, 12345);
  assert.equal(mp.fileName, 'photo_555.jpg');

  assert.equal(env._store.get('cur:c1'), '11', 'cursor moved to the last message id');
});

test('mirror tick: video with server-capped chunk size is chunked and complete', async () => {
  const env = mockEnv({ 'cfg:state': JSON.stringify(baseState()) });
  eitaaQueue = [
    hexToBytes(ref.responses.messagesVideo),
    encUploadFileResponse(new Uint8Array(131072).fill(1)), // first chunk: smaller than requested → cap
    encUploadFileResponse(new Uint8Array(131072).fill(2)),
    encUploadFileResponse(new Uint8Array(37856).fill(3)),
  ];
  await W.runTick(env, {});
  assert.equal(baleCalls.length, 1);
  assert.equal(baleCalls[0].method, 'sendVideo');
  const mp = parseMultipart(baleCalls[0].body);
  assert.equal(mp.fileSize, 300000);
  assert.equal(mp.fileName, 'document_999.mp4');
  assert.equal(env._store.get('cur:c1'), '20');

  const state = JSON.parse(env._store.get('cfg:state'));
  assert.equal(state.chunkSize, 131072, 'discovered chunk cap is remembered');
});

test('mirror tick: a failing message does not advance the cursor', async () => {
  const env = mockEnv({ 'cfg:state': JSON.stringify(baseState()) });
  eitaaQueue = [
    hexToBytes(ref.responses.messages),
    new Error('network down'), // photo download fails (3 transport attempts → same error)
    new Error('network down'),
    new Error('network down'),
  ];
  await W.runTick(env, {});
  assert.ok(baleCalls.some((c) => c.method === 'sendMessage'), 'the text message was sent');
  assert.ok(!baleCalls.some((c) => c.method === 'sendPhoto' && parseMultipart(c.body).fileSize > 0), 'the photo never landed');
  assert.equal(env._store.get('cur:c1'), '10', 'cursor stops before the failed message');
  const fails = JSON.parse(env._store.get('fails'));
  assert.equal(fails['c1:11'], 1, 'failure counted for retry');
});

test('setup wizard API: unlock → login → bale token → add channel', async () => {
  const env = mockEnv({});
  env.SETUP_KEY = undefined;
  // 1) first run unlocks and sets a PIN
  let res = await W.handleApi(
    new Request('https://x/api/unlock', { method: 'POST', body: JSON.stringify({ key: '1234' }) }),
    env,
    'unlock'
  );
  assert.deepEqual(await res.json(), { ok: true });

  // 2) send login code (mock Eitaa answers with auth.sentCode)
  eitaaQueue = [hexToBytes(ref.responses.sentCode)];
  res = await W.handleApi(
    new Request('https://x/api/eitaa/send-code', {
      method: 'POST',
      headers: { 'X-Key': '1234', 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '09121234567' }),
    }),
    env,
    'eitaa/send-code'
  );
  let j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.phone_code_hash, 'HASH123');
  const st1 = JSON.parse(env._store.get('cfg:state'));
  assert.equal(st1.session.phone, '989121234567', 'phone normalized to international');
  assert.ok(st1.session.imei.includes('__web'), 'imei generated');

  // 3) sign in (mock answers with auth.authorization carrying a token)
  eitaaQueue = [hexToBytes(ref.responses.authorization)];
  res = await W.handleApi(
    new Request('https://x/api/eitaa/sign-in', {
      method: 'POST',
      headers: { 'X-Key': '1234', 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '989121234567', code: '12345', hash: 'HASH123' }),
    }),
    env,
    'eitaa/sign-in'
  );
  j = await res.json();
  assert.equal(j.ok, true);
  const st2 = JSON.parse(env._store.get('cfg:state'));
  assert.equal(st2.session.token, 'TOKEN1', 'session token saved');

  // 4) save bale token (mock getMe)
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes('tapi.bale.ai') && u.endsWith('/getMe')) {
      return new Response(JSON.stringify({ ok: true, result: { username: 'mirror_bot' } }), { status: 200 });
    }
    return origFetch(url, opts);
  };
  res = await W.handleApi(
    new Request('https://x/api/bale/token', {
      method: 'POST',
      headers: { 'X-Key': '1234', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: '123:ABC' }),
    }),
    env,
    'bale/token'
  );
  j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.bot, 'mirror_bot');

  // 5) add a channel pair (mock resolve + latest-message lookup)
  installFetch();
  eitaaQueue = [hexToBytes(ref.responses.resolvedPeer), hexToBytes(ref.responses.messages)];
  res = await W.handleApi(
    new Request('https://x/api/channels/add', {
      method: 'POST',
      headers: { 'X-Key': '1234', 'Content-Type': 'application/json' },
      body: JSON.stringify({ eitaa: 'https://eitaa.me/testchan', bale: '@balechan', backfill: false }),
    }),
    env,
    'channels/add'
  );
  j = await res.json();
  assert.equal(j.ok, true);
  const st3 = JSON.parse(env._store.get('cfg:state'));
  assert.equal(st3.channels.length, 1);
  assert.equal(st3.channels[0].eitaa, '@testchan');
  assert.equal(st3.channels[0].title, 'Test Channel');
  assert.equal(env._store.get('cur:' + st3.channels[0].id), '11', 'cursor starts at the latest message id (no backfill)');

  // 6) wrong key is rejected
  res = await W.handleApi(
    new Request('https://x/api/status', { headers: { 'X-Key': 'wrong' } }),
    env,
    'status'
  );
  assert.equal(res.status, 401);
});

test('planMessage classifies media types', () => {
  const photoMsg = { _: 'message', id: 1, message: 'hi', entities: null, media: { _: 'messageMediaPhoto', photo: { id: 1, access_hash: 2, file_reference: new Uint8Array(1), sizes: [{ _: 'photoSize', type: 'y', w: 1, h: 1, size: 5 }] } } };
  const p = W.planMessage(photoMsg)[0];
  assert.equal(p.method, 'sendPhoto');
  assert.equal(p.field, 'photo');
  assert.equal(p.size, 5);

  const gifMsg = { _: 'message', id: 2, message: '', entities: null, media: { _: 'messageMediaDocument', document: { id: 9, access_hash: 8, file_reference: new Uint8Array(1), mime_type: 'video/mp4', size: 100, attributes: [{ _: 'documentAttributeAnimated' }, { _: 'documentAttributeFilename', file_name: 'a.gif' }] } } };
  const g = W.planMessage(gifMsg)[0];
  assert.equal(g.method, 'sendAnimation');
  assert.equal(g.filename, 'a.gif');

  const voiceMsg = { _: 'message', id: 3, message: '', entities: null, media: { _: 'messageMediaDocument', document: { id: 9, access_hash: 8, file_reference: new Uint8Array(1), mime_type: 'audio/ogg', size: 100, attributes: [{ _: 'documentAttributeAudio', voice: true, duration: 3 }] } } };
  const v = W.planMessage(voiceMsg)[0];
  assert.equal(v.method, 'sendVoice');

  const pollMsg = { _: 'message', id: 4, message: '', entities: null, media: { _: 'messageMediaPoll', poll: { question: 'q?', answers: [{ text: 'a1' }, { text: 'a2' }] } } };
  const pl = W.planMessage(pollMsg)[0];
  assert.equal(pl.type, 'notice');
  assert.ok(pl.text.includes('q?'));
});

test('groupUnits: albums stay together, singles stay apart', () => {
  const mk = (id, gid) => ({ id, grouped_id: gid });
  const units = W.groupUnits([mk(1, null), mk(2, 777), mk(3, 777), mk(4, 778), mk(5, null)]);
  assert.equal(units.length, 4);
  assert.deepEqual(units.map((u) => u.msgs.map((m) => m.id)), [[1], [2, 3], [4], [5]]);
  assert.equal(units[1].gid, '777');
});

test('album: grouped photo + video become one sendMediaGroup with a single caption', async () => {
  const env = mockEnv({ 'cfg:state': JSON.stringify(baseState()) });
  eitaaQueue = [
    hexToBytes(ref.responses.messagesAlbum), // getHistory → album of 2 (ids 30, 31)
    encUploadFileResponse(new Uint8Array(12345).fill(7)), // photo chunk
    encUploadFileResponse(new Uint8Array(300000).fill(3)), // video chunk
  ];
  await W.runTick(env, {});
  const groupCalls = baleCalls.filter((c) => c.method === 'sendMediaGroup');
  assert.equal(groupCalls.length, 1, 'exactly one media-group call');
  assert.equal(baleCalls.length, 1, 'no stray individual sends');
  const { fields, files } = parseMultipartAll(groupCalls[0].body);
  const media = JSON.parse(fields.media);
  assert.equal(media.length, 2);
  assert.equal(media[0].type, 'photo');
  assert.equal(media[0].media, 'attach://f0');
  assert.equal(media[0].caption, 'کپشن');
  assert.equal(media[1].type, 'video');
  assert.equal(media[1].media, 'attach://f1');
  assert.equal(media[1].caption, undefined);
  assert.equal(fields.chat_id, '@balechan');
  assert.deepEqual(files.map((f) => f.name), ['f0', 'f1']);
  assert.equal(files[0].size, 12345);
  assert.equal(files[1].size, 300000);
  const hmap = JSON.parse(env._store.get('hmap:c1'));
  assert.equal(hmap['30'].k, 'album');
  assert.deepEqual(hmap['30'].b, [100]);
  assert.deepEqual(hmap['31'].b, [101]);
  assert.equal(hmap['30'].cb, 100);
  assert.equal(hmap['30'].m, 'p:555');
  assert.equal(hmap['31'].m, 'd:999');
  assert.equal(env._store.get('cur:c1'), '31');
});

test('edit sync: text and album-caption edits reach Bale', async () => {
  const env = mockEnv({
    'cfg:state': JSON.stringify(baseState()),
    'cur:c1': '31',
    'hmap:c1': JSON.stringify({
      '10': { e: 0, k: 'text', c: 10, cb: 100, b: [100], m: '' },
      '30': { e: 0, k: 'album', c: 30, cb: 200, b: [200], m: 'p:555' },
    }),
  });
  eitaaQueue = [
    hexToBytes(ref.responses.messagesAlbum), // getHistory: nothing new (ids ≤ cursor)
    hexToBytes(ref.responses.channelMessagesEdit), // edits for 10 and 30
  ];
  await W.runTick(env, {});
  const texts = baleCalls.filter((c) => c.method === 'editMessageText');
  assert.equal(texts.length, 1);
  const tb = JSON.parse(Buffer.from(texts[0].body).toString('utf8'));
  assert.equal(tb.message_id, 100);
  assert.equal(tb.text, 'متن ویرایش‌شده');
  const caps = baleCalls.filter((c) => c.method === 'editMessageCaption');
  assert.equal(caps.length, 1);
  const cb = JSON.parse(Buffer.from(caps[0].body).toString('utf8'));
  assert.equal(cb.message_id, 200);
  assert.equal(cb.caption, 'کپشن تازه');
  const hmap = JSON.parse(env._store.get('hmap:c1'));
  assert.equal(hmap['10'].e, 1700000500);
  assert.equal(hmap['30'].e, 1700000600);
});

test('delete sync: deleted Eitaa messages are deleted from Bale', async () => {
  const env = mockEnv({
    'cfg:state': JSON.stringify(baseState()),
    'cur:c1': '31',
    'hmap:c1': JSON.stringify({
      '10': { e: 0, k: 'text', c: 10, cb: 100, b: [100], m: '' },
      '30': { e: 0, k: 'album', c: 30, cb: 200, b: [200, 201], m: 'p:555' },
    }),
  });
  eitaaQueue = [
    hexToBytes(ref.responses.messagesAlbum),
    hexToBytes(ref.responses.channelMessagesDelete),
  ];
  await W.runTick(env, {});
  const dels = baleCalls.filter((c) => c.method === 'deleteMessage');
  assert.equal(dels.length, 3);
  const ids = dels.map((c) => JSON.parse(Buffer.from(c.body).toString('utf8')).message_id).sort((a, b) => a - b);
  assert.deepEqual(ids, [100, 200, 201]);
  const hmap = JSON.parse(env._store.get('hmap:c1') || '{}');
  assert.deepEqual(hmap, {});
});

test('acquireTickLock: a fresh lock blocks, a stale lock is taken over', async () => {
  const env = mockEnv({});
  assert.equal(await W.acquireTickLock(env), true);
  assert.equal(await W.acquireTickLock(env), false, 'second acquire is blocked');
  await W.releaseTickLock(env);
  assert.equal(await W.acquireTickLock(env), true, 'after release the lock is free');
  await W.releaseTickLock(env);
  env._store.set('lock:tick', String(Date.now() - 10 * 60 * 1000)); // crashed tick
  assert.equal(await W.acquireTickLock(env), true, 'stale lock is taken over');
  await W.releaseTickLock(env);
});

test('overlapping ticks cannot double-send media (tick lock regression)', async () => {
  const env = mockEnv({ 'cfg:state': JSON.stringify(baseState()) });
  let release;
  const gate = new Promise((res) => {
    release = res;
  });
  let tick2Downloaded = false;
  eitaaQueue = [
    hexToBytes(ref.responses.messages), // tick1: getHistory → text + photo
    async () => {
      await gate; // tick1 stalls inside the photo download…
      return encUploadFileResponse(new Uint8Array(12345).fill(7));
    },
    hexToBytes(ref.responses.messages), // tick2: getHistory sees the same messages
    hexToBytes(ref.responses.messages), // tick1's edit-check (no changes)
    async () => {
      tick2Downloaded = true; // only reachable if the lock fails to stop tick2
      return encUploadFileResponse(new Uint8Array(12345).fill(9));
    },
  ];
  const t1 = W.runTick(env, {});
  await new Promise((res) => setTimeout(res, 30)); // let tick1 reach the gate
  const t2 = await W.runTick(env, {}); // overlapping tick runs to completion first
  assert.equal(baleCalls.filter((c) => c.method === 'sendPhoto').length, 0, 'no photo delivered yet');
  assert.equal(baleCalls.filter((c) => c.method === 'sendMessage').length, 1, 'only tick1 sent the text');
  assert.ok(JSON.stringify(t2.notes || []).includes('تکراری'), 'tick2 explains it skipped to avoid duplicates');
  release();
  await t1;
  assert.equal(tick2Downloaded, false, 'tick2 never even downloaded the photo');
  assert.equal(baleCalls.filter((c) => c.method === 'sendPhoto').length, 1, 'exactly one photo delivered overall');
  assert.equal(baleCalls.filter((c) => c.method === 'sendMessage').length, 1, 'exactly one text delivered overall');
  assert.equal(env._store.get('cur:c1'), '11');
});
