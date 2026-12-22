/* Cross-check the JS TL encoders/decoder against PyEitaa-generated blobs.
 * Run:  python3 tools/ref_gen.py && node --test tests/protocol.test.mjs */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import * as W from '../worker/worker.js';

const ref = JSON.parse(readFileSync('/tmp/eitaa_ref.json', 'utf8'));

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function toHex(u) {
  return [...u].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function eqHex(actual, wantHex, name) {
  assert.equal(toHex(actual), wantHex, name + ' bytes differ');
}

/* ---------------- request encoders ---------------- */

test('encSendCode matches PyEitaa', () => {
  eqHex(W.encSendCode('989121234567'), ref.requests.sendCode, 'sendCode');
});
test('encSignIn matches PyEitaa', () => {
  eqHex(W.encSignIn('989121234567', 'HASH', '12345'), ref.requests.signIn, 'signIn');
});
test('encSignUp matches PyEitaa', () => {
  eqHex(W.encSignUp('989121234567', 'HASH', '12345', 'Ali', 'Rez'), ref.requests.signUp, 'signUp');
});
test('encCheckPassword matches PyEitaa', () => {
  eqHex(
    W.encCheckPassword(123, new Uint8Array(256).fill(1), new Uint8Array(32).fill(2)),
    ref.requests.checkPassword,
    'checkPassword'
  );
});
test('encGetPassword matches PyEitaa', () => {
  eqHex(W.encGetPassword(), ref.requests.getPassword, 'getPassword');
});
test('encRefreshToken matches PyEitaa', () => {
  eqHex(W.encRefreshToken(), ref.requests.refreshToken, 'refreshToken');
});
test('encResolveUsername matches PyEitaa', () => {
  eqHex(W.encResolveUsername('mychannel'), ref.requests.resolveUsername, 'resolveUsername');
});
test('encGetHistory matches PyEitaa', () => {
  eqHex(
    W.encGetHistory(
      { kind: 'channel', id: '123456', access_hash: '789' },
      { offset_id: 0, offset_date: 0, add_offset: 0, limit: 100, max_id: 0, min_id: 0 }
    ),
    ref.requests.getHistory,
    'getHistory'
  );
});
test('encGetFile (document) matches PyEitaa', () => {
  eqHex(
    W.encGetFile({ kind: 'doc', id: '11', access_hash: '22', file_reference: new Uint8Array([0xaa, 0xbb]), thumb_size: '' }, 0, 131072),
    ref.requests.getFileDoc,
    'getFileDoc'
  );
});
test('encGetFile (photo) matches PyEitaa', () => {
  eqHex(
    W.encGetFile({ kind: 'photo', id: '11', access_hash: '22', file_reference: new Uint8Array([0xaa, 0xbb]), thumb_size: 'y' }, 1048576, 1048576),
    ref.requests.getFilePhoto,
    'getFilePhoto'
  );
});
test('encLogOut matches PyEitaa', () => {
  eqHex(W.encLogOut(), ref.requests.logOut, 'logOut');
});
test('encGetUsersSelf matches PyEitaa', () => {
  eqHex(W.encGetUsersSelf(), ref.requests.getUsersSelf, 'getUsersSelf');
});
test('encInputPeer variants match PyEitaa', () => {
  eqHex(W.encInputPeer({ kind: 'channel', id: '123456', access_hash: '789' }), ref.requests.inputPeerChannel, 'inputPeerChannel');
  eqHex(W.encInputPeer({ kind: 'chat', id: '55' }), ref.requests.inputPeerChat, 'inputPeerChat');
  eqHex(W.encInputPeer({ kind: 'user', id: '55', access_hash: '66' }), ref.requests.inputPeerUser, 'inputPeerUser');
  eqHex(W.encInputPeer({ kind: 'empty' }), ref.requests.inputPeerEmpty, 'inputPeerEmpty');
});
test('encInputFileLocation variants match PyEitaa', () => {
  eqHex(
    W.encInputFileLocation({ kind: 'photo', id: '11', access_hash: '22', file_reference: new Uint8Array([0xaa, 0xbb]), thumb_size: 'y' }),
    ref.requests.inputPhotoFileLocation,
    'inputPhotoFileLocation'
  );
  eqHex(
    W.encInputFileLocation({ kind: 'doc', id: '11', access_hash: '22', file_reference: new Uint8Array([0xaa, 0xbb]), thumb_size: '' }),
    ref.requests.inputDocumentFileLocation,
    'inputDocumentFileLocation'
  );
});
test('encRequest (eitaaObject envelope) matches PyEitaa', () => {
  eqHex(
    W.encRequest({ session: { token: 'TOK', imei: 'IMEI' }, bytes: hexToBytes(ref.requests.sendCode) }),
    ref.requests.eitaaObject,
    'eitaaObject'
  );
});
test('eitaaGenerateImei matches PyEitaa', async () => {
  const v = await W.eitaaGenerateImei(ref.imei.phone, ref.imei.now_ms);
  assert.equal(v, ref.imei.value);
});

/* ---------------- response decoder ---------------- */

test('decode auth.sentCode', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.sentCode));
  const e = ref.expected.sentCode;
  assert.equal(o._, e._);
  assert.equal(o.phone_code_hash, e.phone_code_hash);
  assert.equal(o.type._, e.type_);
  assert.equal(o.type.length, e.type_length);
});

test('decode auth.authorization', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.authorization));
  const e = ref.expected.authorization;
  assert.equal(o._, e._);
  assert.equal(o.token, e.token);
  assert.equal(String(o.user.id), e.user_id);
  assert.equal(o.user.first_name, e.user_first_name);
});

test('decode error', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.error));
  const e = ref.expected.error;
  assert.equal(o._, e._);
  assert.equal(o.code, e.code);
  assert.equal(o.text, e.text);
});

test('decode messages.messages (rich)', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.messages));
  const e = ref.expected.messages;
  assert.equal(o._, e._);
  assert.equal(o.messages.length, e.n_messages);
  assert.equal(o.chats.length, e.n_chats);
  assert.equal(o.users.length, e.n_users);
  const [m1, m2] = o.messages;
  assert.equal(m1.id, e.msg1_id);
  assert.equal(m1.message, e.msg1_text);
  assert.equal(String(m1.grouped_id), e.msg1_grouped);
  assert.equal(m1.entities[0]._, e.msg1_entity);
  assert.equal(m1.entities[0].offset, e.msg1_entity_offset);
  assert.equal(m1.entities[0].length, e.msg1_entity_length);
  assert.equal(m2.id, e.msg2_id);
  assert.equal(m2.message, e.msg2_text);
  assert.equal(m2.media._, e.msg2_media);
  const photo = m2.media.photo;
  assert.equal(String(photo.id), e.photo_id);
  assert.equal(String(photo.access_hash), e.photo_access_hash);
  assert.equal(toHex(photo.file_reference), e.photo_ref);
  const sy = photo.sizes.find((s) => s.type === 'y');
  const sx = photo.sizes.find((s) => s.type === 'x');
  assert.equal(sy.size, e.photo_size_y);
  assert.equal(sx.size, e.photo_size_x);
  const ch = o.chats[0];
  assert.equal(String(ch.id), e.channel_id);
  assert.equal(ch.title, e.channel_title);
  assert.equal(String(ch.access_hash), e.channel_access_hash);
});

test('decode upload.file', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.uploadFile));
  const e = ref.expected.uploadFile;
  assert.equal(o._, e._);
  assert.equal(o.type._, e.type_);
  assert.equal(o.mtime, e.mtime);
  assert.equal(toHex(o.bytes), e.bytes);
});

test('decode contacts.resolvedPeer', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.resolvedPeer));
  const e = ref.expected.resolvedPeer;
  assert.equal(o._, e._);
  assert.equal(o.peer._, e.peer_);
  assert.equal(String(o.peer.channel_id), e.peer_channel_id);
  assert.equal(o.chats[0].title, e.chat_title);
});

test('decode token lifecycle objects', async () => {
  const a = await W.tlDecodeResponse(hexToBytes(ref.responses.expireToken));
  assert.equal(a._, ref.expected.expireToken._);
  const b = await W.tlDecodeResponse(hexToBytes(ref.responses.updatesToken));
  const e = ref.expected.updatesToken;
  assert.equal(b._, e._);
  assert.equal(b.token, e.token);
  assert.equal(b.expire, e.expire);
  assert.equal(b.date, e.date);
  const c = await W.tlDecodeResponse(hexToBytes(ref.responses.pong));
  assert.equal(String(c.msg_id), ref.expected.pong.msg_id);
});

test('decode account.password', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.accountPassword));
  const e = ref.expected.accountPassword;
  assert.equal(o._, e._);
  assert.equal(o.hint, e.hint);
  assert.equal(String(o.srp_id), e.srp_id);
  assert.equal(o.current_algo._, e.algo_);
  assert.equal(o.current_algo.g, e.algo_g);
  assert.equal(o.srp_B.length, e.srp_B_len);
});

test('decode auth.authorizationSignUpRequired', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.authSignUpRequired));
  assert.equal(o._, ref.expected.authSignUpRequired._);
});

test('decode gzip_packed envelope', async () => {
  const inner = hexToBytes(ref.responses.messages);
  const gz = new Uint8Array(gzipSync(inner));
  const w = new W.TlWriter(64 + gz.length);
  w.u32(0x3072cfa1);
  w.tlBytes(gz);
  const o = await W.tlDecodeResponse(w.out());
  assert.equal(o._, 'messages.messages');
  assert.equal(o.messages.length, 2);
});

test('renderEntities produces Bale markdown', () => {
  const text = 'سلام دنیا';
  const ents = [{ _: 'messageEntityBold', offset: 0, length: 4 }];
  const out = W.renderEntities(text, ents);
  assert.equal(out, '*سلام* دنیا');
  assert.equal(W.renderEntities('plain *text*', []), 'plain *text*');
  assert.equal(
    W.renderEntities('see this', [{ _: 'messageEntityTextUrl', offset: 0, length: 3, url: 'https://x.ir' }]),
    '[see](https://x.ir) this'
  );
});

test('encGetChannelMessages matches PyEitaa', () => {
  eqHex(
    W.encGetChannelMessages({ kind: 'channel', id: '123456', access_hash: '789' }, [7, 8]),
    ref.requests.getChannelMessages,
    'getChannelMessages'
  );
});

test('encGetMessages matches PyEitaa', () => {
  eqHex(W.encGetMessages([7]), ref.requests.getMessages, 'getMessages');
});

test('encInputChannel matches PyEitaa', () => {
  eqHex(W.encInputChannel({ kind: 'channel', id: '123456', access_hash: '789' }), ref.requests.inputChannel, 'inputChannel');
  eqHex(W.encInputChannel({ kind: 'chat', id: '55' }), ref.requests.inputChannelEmpty, 'inputChannelEmpty');
});

test('decode messages.channelMessages (edit dates)', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.channelMessagesEdit));
  const e = ref.expected.channelMessagesEdit;
  assert.equal(o._, e._);
  assert.equal(o.pts, e.pts);
  assert.equal(o.messages.length, e.n);
  const [m1, m2] = o.messages;
  assert.equal(m1.id, e.m1_id);
  assert.equal(m1.message, e.m1_text);
  assert.equal(m1.edit_date, e.m1_edit_date);
  assert.equal(m2.id, e.m2_id);
  assert.equal(m2.message, e.m2_text);
  assert.equal(m2.edit_date, e.m2_edit_date);
  assert.equal(String(m2.grouped_id), e.m2_grouped);
  assert.equal(m2.media._, e.m2_media);
});

test('decode messageEmpty inside channelMessages', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.channelMessagesDelete));
  const e = ref.expected.channelMessagesDelete;
  assert.equal(o._, e._);
  assert.equal(o.messages.length, e.n);
  assert.equal(o.messages[0]._, e.m1_);
  assert.equal(o.messages[0].id, e.m1_id);
  assert.equal(o.messages[1]._, e.m2_);
  assert.equal(o.messages[1].id, e.m2_id);
});

test('decode messagesAlbum (grouped photo + video)', async () => {
  const o = await W.tlDecodeResponse(hexToBytes(ref.responses.messagesAlbum));
  const e = ref.expected.messagesAlbum;
  assert.equal(o._, e._);
  assert.equal(o.messages.length, e.n);
  const [m1, m2] = o.messages;
  assert.equal(m1.id, e.m1_id);
  assert.equal(m1.message, e.m1_text);
  assert.equal(String(m1.grouped_id), e.m1_grouped);
  assert.equal(m1.media._, e.m1_media);
  assert.equal(m2.id, e.m2_id);
  assert.equal(String(m2.grouped_id), e.m2_grouped);
  assert.equal(m2.media._, e.m2_media);
  assert.equal(String(m2.media.document.id), e.m2_doc_id);
  assert.equal(m2.media.document.size, e.m2_doc_size);
});
