/* ============================================================
 * 02-eitaa.js — request encoders, HTTPS transport, token lifecycle
 * Ported from PyEitaa (https://github.com/Ho3einX/PyEitaa): the Eitaa
 * protocol is plain TL-over-HTTPS — every request is one POST whose body
 * is an `eitaaObject{token, imei, packed_data, layer, flags}` and the
 * response body is one plain TL object.
 * ============================================================ */
'use strict';

const EITAA_LAYER = 135;
const EITAA_WEB_FLAGS = 128;
const EITAA_API_ID = 1025907;
const EITAA_API_HASH = '452b0359b988148995f22ff0f4229750';
const EITAA_MAX_TOKEN_RETRIES = 7;

const EITAA_CLIENT_SERVERS = [
  'https://hasan.eitaa.ir/eitaa/', 'https://hosna.eitaa.ir/eitaa/',
  'https://armita.eitaa.ir/eitaa/', 'https://majid.eitaa.ir/eitaa/',
  'https://alireza.eitaa.ir/eitaa/', 'https://mostafa.eitaa.ir/eitaa/',
  'https://sajad.eitaa.ir/eitaa/', 'https://bagher.eitaa.ir/eitaa/',
  'https://sadegh.eitaa.ir/eitaa/', 'https://kazem.eitaa.ir/eitaa/',
];
const EITAA_DOWNLOAD_SERVERS = [
  'https://mohsen.eitaa.com/eitaa/', 'https://ghasem.eitaa.com/eitaa/',
  'https://hadi.eitaa.com/eitaa/', 'https://hossein.eitaa.com/eitaa/',
  'https://vahid.eitaa.com/eitaa/',
];
const EITAA_UPLOAD_SERVERS = [
  'https://alzheimer.eitaa.com/eitaa/', 'https://fateme.eitaa.com/eitaa/',
  'https://ali.eitaa.com/eitaa/', 'https://meysam.eitaa.com/eitaa/',
];
const EITAA_POOLS = {
  client: EITAA_CLIENT_SERVERS,
  download: EITAA_DOWNLOAD_SERVERS,
  upload: EITAA_UPLOAD_SERVERS,
};

const EITAA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
  'Origin': 'https://web.eitaa.com',
  'Referer': 'https://web.eitaa.com/',
  'Content-Type': 'application/octet-stream',
};

class EitaaRpcError extends Error {
  constructor(code, text) {
    super('Eitaa RPC error ' + code + ': ' + text);
    this.code = code;
    this.text = text;
    this.name = 'EitaaRpcError';
  }
}

/* ---------------- encoders ---------------- */

function encRequest(inner) {
  // eitaaObject { token, imei, packed_data, layer, flags }
  const w = new TlWriter(256 + inner.bytes.length);
  w.u32(TL_IDS.eitaaObject);
  w.tlStr(inner.session.token || '');
  w.tlStr(inner.session.imei);
  w.tlBytes(inner.bytes);
  w.i32(EITAA_LAYER);
  w.i32(EITAA_WEB_FLAGS);
  return w.out();
}

function encAppInfo(w, info) {
  w.u32(TL_IDS.eitaaAppInfo);
  w.i32(EITAA_API_ID);
  w.tlStr(info.device_model);
  w.tlStr(info.system_version);
  w.tlStr(info.app_version);
  w.tlStr(info.lang_code);
  w.tlStr(info.sign || '');
}

function eitaaAppInfoObj() {
  return {
    device_model: 'Eitaa Web',
    system_version: 'Linux',
    app_version: '1.0',
    lang_code: 'fa',
    sign: '',
  };
}

function encSendCode(phone) {
  const w = new TlWriter(128);
  w.u32(TL_IDS['auth.sendCode']);
  w.tlStr(phone);
  w.i32(EITAA_API_ID);
  w.tlStr(EITAA_API_HASH);
  w.u32(TL_IDS.codeSettings); // empty settings, flags = 0
  w.i32(0);
  return w.out();
}

function encSignIn(phone, phoneCodeHash, code) {
  const w = new TlWriter(128);
  w.u32(TL_IDS['auth.signIn']);
  w.tlStr(phone);
  w.tlStr(phoneCodeHash);
  w.tlStr(code);
  return w.out();
}

function encSignUp(phone, phoneCodeHash, code, firstName, lastName) {
  const w = new TlWriter(256);
  w.u32(TL_IDS['auth.signUp']);
  w.tlStr(phone);
  w.tlStr(phoneCodeHash);
  w.tlStr(code);
  w.tlStr(firstName);
  w.tlStr(lastName);
  encAppInfo(w, eitaaAppInfoObj());
  return w.out();
}

function encCheckPassword(srpId, aBytes, m1Bytes) {
  const w = new TlWriter(512);
  w.u32(TL_IDS['auth.checkPassword']);
  w.u32(TL_IDS.inputCheckPasswordSRP);
  w.i64(BigInt(srpId));
  w.tlBytes(aBytes);
  w.tlBytes(m1Bytes);
  return w.out();
}

function encLogOut() {
  const w = new TlWriter(8);
  w.u32(TL_IDS['auth.logOut']);
  return w.out();
}

function encGetPassword() {
  const w = new TlWriter(8);
  w.u32(TL_IDS['account.getPassword']);
  return w.out();
}

function encRefreshToken() {
  const w = new TlWriter(128);
  w.u32(TL_IDS.eitaaRefreshToken);
  encAppInfo(w, eitaaAppInfoObj());
  return w.out();
}

function encResolveUsername(username) {
  const w = new TlWriter(64);
  w.u32(TL_IDS['contacts.resolveUsername']);
  w.tlStr(username);
  return w.out();
}

function encInputPeer(peer) {
  // peer: {kind:'channel'|'chat'|'user'|'empty', id, access_hash}
  const w = new TlWriter(32);
  if (peer.kind === 'channel') {
    w.u32(TL_IDS.inputPeerChannel);
    w.i64(BigInt(peer.id));
    w.i64(BigInt(peer.access_hash || 0));
  } else if (peer.kind === 'chat') {
    w.u32(TL_IDS.inputPeerChat);
    w.i64(BigInt(peer.id));
  } else if (peer.kind === 'user') {
    w.u32(TL_IDS.inputPeerUser);
    w.i64(BigInt(peer.id));
    w.i64(BigInt(peer.access_hash || 0));
  } else {
    w.u32(TL_IDS.inputPeerEmpty);
  }
  return w.out();
}

function encGetHistory(peer, opts) {
  const w = new TlWriter(128);
  w.u32(TL_IDS['messages.getHistory']);
  w.raw(encInputPeer(peer));
  w.i32(opts.offset_id | 0);
  w.i32(opts.offset_date | 0);
  w.i32(opts.add_offset | 0);
  w.i32(opts.limit | 0);
  w.i32(opts.max_id | 0);
  w.i32(opts.min_id | 0);
  w.i64(0n); // hash
  return w.out();
}

function encInputChannel(peer) {
  const w = new TlWriter(24);
  if (peer.kind === 'channel') {
    w.u32(TL_IDS.inputChannel);
    w.i64(BigInt(peer.id));
    w.i64(BigInt(peer.access_hash || 0));
  } else {
    w.u32(TL_IDS.inputChannelEmpty);
  }
  return w.out();
}

function encInputMessageIds(ids) {
  const w = new TlWriter(8 + ids.length * 12);
  w.u32(TL_VECTOR_ID);
  w.i32(ids.length);
  for (const id of ids) {
    w.u32(TL_IDS.inputMessageID);
    w.i32(Number(id) | 0);
  }
  return w.out();
}

function encGetChannelMessages(peer, ids) {
  const w = new TlWriter(32 + ids.length * 12);
  w.u32(TL_IDS['channels.getMessages']);
  w.raw(encInputChannel(peer));
  w.raw(encInputMessageIds(ids));
  return w.out();
}

function encGetMessages(ids) {
  const w = new TlWriter(16 + ids.length * 12);
  w.u32(TL_IDS['messages.getMessages']);
  w.raw(encInputMessageIds(ids));
  return w.out();
}

function encInputFileLocation(loc) {
  const w = new TlWriter(160);
  if (loc.kind === 'photo') {
    w.u32(TL_IDS.inputPhotoFileLocation);
    w.i64(BigInt(loc.id));
    w.i64(BigInt(loc.access_hash));
    w.tlBytes(loc.file_reference);
    w.tlStr(loc.thumb_size || '');
  } else {
    w.u32(TL_IDS.inputDocumentFileLocation);
    w.i64(BigInt(loc.id));
    w.i64(BigInt(loc.access_hash));
    w.tlBytes(loc.file_reference);
    w.tlStr(loc.thumb_size || '');
  }
  return w.out();
}

function encGetFile(loc, offset, limit) {
  const w = new TlWriter(512);
  w.u32(TL_IDS['upload.getFile']);
  w.i32(1); // flags: precise = true
  w.raw(encInputFileLocation(loc));
  w.i32(offset | 0);
  w.i32(limit | 0);
  return w.out();
}

function encGetUsersSelf() {
  const w = new TlWriter(32);
  w.u32(TL_IDS['users.getUsers']);
  w.u32(TL_VECTOR_ID);
  w.i32(1);
  w.u32(TL_IDS.inputUserSelf);
  return w.out();
}

/* ---------------- transport ---------------- */

async function eitaaHttpPost(url, payload) {
  let headers = EITAA_HEADERS;
  try {
    return await fetch(url, { method: 'POST', headers, body: payload });
  } catch (e) {
    if (String(e).includes('User-Agent') || e instanceof TypeError) {
      headers = { ...EITAA_HEADERS };
      delete headers['User-Agent'];
      return await fetch(url, { method: 'POST', headers, body: payload });
    }
    throw e;
  }
}

async function eitaaTransport(payload, pool = 'client', channel = 'main', subBudget) {
  const servers = EITAA_POOLS[pool] || EITAA_POOLS.client;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const url = servers[Math.floor(Math.random() * servers.length)];
    try {
      if (subBudget) {
        if (subBudget.external <= 0) throw new Error('subrequest budget exhausted');
        subBudget.external--;
      }
      const res = await eitaaHttpPost(url, payload);
      if (res.status !== 200) {
        lastErr = new Error('HTTP ' + res.status + ' from ' + url);
        continue;
      }
      const data = new Uint8Array(await res.arrayBuffer());
      if (!data.length) {
        lastErr = new Error('empty response from ' + url);
        continue;
      }
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Eitaa transport failed');
}

/* ---------------- token lifecycle ---------------- */

let _msgIdState = 0;
function eitaaNextMsgId() {
  const now = Date.now() / 1000;
  const seconds = Math.floor(now);
  let msgId = BigInt(seconds) << 32n | (BigInt(Math.floor((now - seconds) * 1e6)) << 2n & 0xfffffffcn);
  if (msgId <= _msgIdState) msgId = _msgIdState + 4n;
  _msgIdState = msgId;
  return msgId;
}

/**
 * Send one serialized TL method inside the eitaaObject envelope.
 * `session` is a mutable {token, imei} object — a refreshed token is written
 * back into it and `ctx.onTokenChange` (optional) is notified.
 */
async function eitaaInvoke(innerBytes, opts) {
  const session = opts.session;
  const pool = opts.pool || 'client';
  const subBudget = opts.subBudget;
  const onChange = opts.onTokenChange || session.onTokenChange;
  let attempt = 0;
  while (true) {
    const payload = encRequest({ session, bytes: innerBytes });
    const data = await eitaaTransport(payload, pool, opts.channel || 'main', subBudget);
    const result = await tlDecodeResponse(data);
    const name = result._;
    if (name === 'error' || name === 'rpc_error') {
      const code = result.code != null ? result.code : result.error_code;
      const text = result.text != null ? result.text : result.error_message || '';
      if (code === 401 && text === 'INVALID_LOGIN' && session.token && attempt < EITAA_MAX_TOKEN_RETRIES) {
        attempt++;
        await eitaaRefreshToken(session, { ...opts, onTokenChange: onChange });
        continue;
      }
      throw new EitaaRpcError(code, text);
    }
    if ((name === 'eitaa_updates_expire_token' || name === 'eitaaUpdatesExpireToken' ||
         name === 'eitaa_token_updating' || name === 'eitaaTokenUpdating') && attempt < EITAA_MAX_TOKEN_RETRIES) {
      attempt++;
      await eitaaRefreshToken(session, { ...opts, onTokenChange: onChange });
      continue;
    }
    if ((name === 'eitaa_updates_token' || name === 'eitaaUpdatesToken') && attempt < EITAA_MAX_TOKEN_RETRIES) {
      attempt++;
      session.token = result.token;
      if (onChange) await onChange(result.token);
      continue;
    }
    if (name === 'auth.authorization' && result.token) {
      session.token = result.token;
      if (onChange) await onChange(result.token);
    }
    return result;
  }
}

async function eitaaRefreshToken(session, opts) {
  const payload = encRequest({ session, bytes: encRefreshToken() });
  const data = await eitaaTransport(payload, 'client', 'main', opts && opts.subBudget);
  const result = await tlDecodeResponse(data);
  const name = result._;
  if (name !== 'eitaa_updates_token' && name !== 'eitaaUpdatesToken') {
    throw new Error('Eitaa token refresh failed: ' + name);
  }
  session.token = result.token;
  if (opts && opts.onTokenChange) await opts.onTokenChange(result.token);
  return result;
}

/* ---------------- login helpers ---------------- */

function eitaaBase36(value) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  if (value === 0) return '0';
  let out = '';
  let v = value;
  while (v) {
    out = alphabet[v % 36] + out;
    v = Math.floor(v / 36);
  }
  return out;
}

function eitaaParsePhone(phone) {
  const digits = String(phone).replace(/[+()\s-]/g, '');
  return /^\d+$/.test(digits) ? digits : null;
}

/** Device id ("imei") exactly like the web client / PyEitaa. */
async function eitaaGenerateImei(phone, nowMs) {
  const now = nowMs == null ? Date.now() : nowMs;
  const account = '1';
  const suffix = '__web';
  let digits = String(phone).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  const stamp = eitaaBase36(now).slice(-8).padStart(8, '0');
  const size = 20 - stamp.length - account.length - suffix.length;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(digits));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, size) + stamp + account + suffix;
}

/** Send the login code. Returns {phone_code_hash, type, _msg_id}. */
async function eitaaSendCode(session, phone, opts) {
  session.imei = await eitaaGenerateImei(phone);
  const msgId = eitaaNextMsgId();
  const result = await eitaaInvoke(encSendCode(phone), { ...opts, session });
  if (result._ === 'pong') {
    return { phone_code_hash: String(msgId), type: 'auth.sentCodeTypeSms', _msg_id: msgId };
  }
  return {
    phone_code_hash: result.phone_code_hash || '',
    type: result.type ? result.type._ : 'auth.sentCodeTypeSms',
    raw: result,
  };
}
