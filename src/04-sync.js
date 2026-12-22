/* ============================================================
 * 04-sync.js — mirror engine: plan messages, download media from
 * Eitaa, forward to Bale, keep cursors/jobs in KV.
 * ============================================================ */
'use strict';

const KV_STATE = 'cfg:state';
const KV_JOB = 'job:active';
const KV_LOG = 'log:ring';
const KV_STS = 'sts';
const JOB_PART_MAX = 20 * 1024 * 1024;
const SUBREQ_BUDGET = 45; // external subrequests per invocation (free plan: 50)

class ChunkCapError extends Error {
  constructor(cap) {
    super('chunk size capped at ' + cap);
    this.cap = cap;
    this.name = 'ChunkCapError';
  }
}
class ShortFileError extends Error {
  constructor(actual) {
    super('file ended early at ' + actual + ' bytes');
    this.actual = actual;
    this.name = 'ShortFileError';
  }
}

/* ---------------- state helpers ---------------- */

function jsonSafe(v) {
  return JSON.parse(
    JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? String(x) : x instanceof Uint8Array ? { __b64: b64encode(x) } : x))
  );
}
function jsonRevive(v) {
  if (v && typeof v === 'object') {
    if (typeof v.__b64 === 'string') return b64decode(v.__b64);
    for (const k of Object.keys(v)) v[k] = jsonRevive(v[k]);
  }
  return v;
}
function b64encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
function b64decode(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function loadState(env) {
  const raw = await env.MIRROR.get(KV_STATE);
  if (!raw) return null;
  return JSON.parse(raw);
}
async function saveState(env, state) {
  await env.MIRROR.put(KV_STATE, JSON.stringify(state));
}

let _logThrottle = 0;
async function pushLog(env, text, force) {
  const now = Date.now();
  if (!force && now - _logThrottle < 30000) return;
  _logThrottle = now;
  try {
    let ring = [];
    try {
      ring = JSON.parse((await env.MIRROR.get(KV_LOG)) || '[]');
    } catch (e) {
      ring = [];
    }
    ring.push({ t: new Date(now).toISOString(), m: String(text).slice(0, 500) });
    while (ring.length > 40) ring.shift();
    await env.MIRROR.put(KV_LOG, JSON.stringify(ring));
  } catch (e) {
    /* logging must never break the sync */
  }
}

let _stsThrottle = 0;
async function pushStatus(env, obj) {
  const now = Date.now();
  if (now - _stsThrottle < 10 * 60 * 1000 && !obj.error) return;
  _stsThrottle = now;
  try {
    await env.MIRROR.put(KV_STS, JSON.stringify({ ...obj, t: new Date(now).toISOString() }));
  } catch (e) {
    /* ignore */
  }
}

/* ---------------- entity resolution ---------------- */

function parseEitaaUsername(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\//i, '');
  if (s.includes('/')) s = s.split('/').filter(Boolean).pop() || s;
  s = s.replace(/^@/, '').replace(/[?#].*$/, '');
  return /^[A-Za-z0-9_]{3,}$/.test(s) ? s : null;
}

function resolvedFrom(res) {
  const peer = res.peer;
  if (peer._ === 'peerChannel') {
    const chat = (res.chats || []).find((c) => (c._ === 'channel' || c._ === 'channelForbidden') && String(c.id) === String(peer.channel_id));
    return { kind: 'channel', id: String(peer.channel_id), access_hash: String((chat && chat.access_hash) || 0), title: (chat && chat.title) || '' };
  }
  if (peer._ === 'peerChat') {
    const chat = (res.chats || []).find((c) => c._ === 'chat' && String(c.id) === String(peer.chat_id));
    return { kind: 'chat', id: String(peer.chat_id), access_hash: '0', title: (chat && chat.title) || '' };
  }
  if (peer._ === 'peerUser') {
    const user = (res.users || []).find((u) => String(u.id) === String(peer.user_id));
    return { kind: 'user', id: String(peer.user_id), access_hash: String((user && user.access_hash) || 0), title: (user && (user.username || user.first_name)) || '' };
  }
  throw new Error('cannot resolve peer type ' + (peer && peer._));
}

async function resolveChannel(env, session, ch, subBudget) {
  const username = parseEitaaUsername(ch.eitaa);
  if (!username) throw new Error('invalid Eitaa username: ' + ch.eitaa);
  const res = await eitaaInvoke(encResolveUsername(username), { session, subBudget });
  if (res._ !== 'contacts.resolvedPeer') throw new Error('resolve failed: ' + res._);
  return resolvedFrom(res);
}

/* ---------------- message planning ---------------- */

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/ogg': 'ogg', 'application/pdf': 'pdf', 'application/zip': 'zip',
  'application/x-rar-compressed': 'rar', 'text/plain': 'txt',
};

function planMessage(msg) {
  const actions = [];
  const text = msg.message || '';
  const ents = msg.entities || null;
  const media = planMedia(msg);
  if (media && media.type === 'notice') {
    if (text) actions.push({ type: 'text', text, entities: ents });
    actions.push(media);
    return actions;
  }
  if (media) {
    media.type = 'media';
    media.caption = text;
    media.entities = ents;
    actions.push(media);
    return actions;
  }
  if (text) {
    actions.push({ type: 'text', text, entities: ents });
    return actions;
  }
  return actions;
}

function planMedia(msg) {
  const media = msg.media;
  if (!media) return null;
  if (media._ === 'messageMediaPhoto' && media.photo) {
    const photo = media.photo;
    const sizes = (photo.sizes || []).filter((s) => s && s._);
    const biggest = sizes[sizes.length - 1] || null;
    if (biggest && biggest._ === 'photoCachedSize' && biggest.bytes) {
      return {
        method: 'sendPhoto', field: 'photo', cached: biggest.bytes, size: biggest.bytes.length,
        filename: 'photo_' + String(photo.id) + '.jpg', mime: 'image/jpeg',
      };
    }
    let size = 0;
    if (biggest) {
      if (typeof biggest.size === 'number') size = biggest.size;
      else if (Array.isArray(biggest.sizes) && biggest.sizes.length) size = Math.max(...biggest.sizes);
    }
    const asDoc = size > BALE_MAX_PHOTO;
    return {
      method: asDoc ? 'sendDocument' : 'sendPhoto',
      field: asDoc ? 'document' : 'photo',
      loc: {
        kind: 'photo', id: String(photo.id), access_hash: String(photo.access_hash),
        file_reference: photo.file_reference, thumb_size: (biggest && biggest.type) || 'x',
      },
      size,
      filename: 'photo_' + String(photo.id) + '.jpg',
      mime: 'image/jpeg',
    };
  }
  if (media._ === 'messageMediaDocument' && media.document) {
    const doc = media.document;
    const attrs = doc.attributes || [];
    let filename = 'document_' + String(doc.id);
    let method = 'sendDocument';
    let field = 'document';
    let hasAnimated = false, hasVideo = false, hasAudio = false, hasVoice = false, hasSticker = false;
    for (const a of attrs) {
      if (a._ === 'documentAttributeFilename' && a.file_name) filename = a.file_name;
      else if (a._ === 'documentAttributeAnimated') hasAnimated = true;
      else if (a._ === 'documentAttributeVideo') hasVideo = true;
      else if (a._ === 'documentAttributeAudio') {
        hasAudio = true;
        if (a.voice) hasVoice = true;
      } else if (a._ === 'documentAttributeSticker') hasSticker = true;
    }
    if (hasAnimated) { method = 'sendAnimation'; field = 'animation'; }
    else if (hasVideo) { method = 'sendVideo'; field = 'video'; }
    else if (hasVoice) { method = 'sendVoice'; field = 'voice'; }
    else if (hasAudio) { method = 'sendAudio'; field = 'audio'; }
    else if (hasSticker) { method = 'sendDocument'; field = 'document'; }
    const mime = doc.mime_type || 'application/octet-stream';
    if (!/\.[A-Za-z0-9]+$/.test(filename)) {
      const ext = EXT_BY_MIME[mime] || 'bin';
      filename = filename + '.' + ext;
    }
    return {
      method, field,
      loc: {
        kind: 'doc', id: String(doc.id), access_hash: String(doc.access_hash),
        file_reference: doc.file_reference, thumb_size: '',
      },
      size: Number(doc.size) || 0,
      filename,
      mime,
    };
  }
  if (media._ === 'messageMediaPoll' && media.poll) {
    const lines = ['📊 نظرسنجی: ' + (media.poll.question || '')];
    for (const a of media.poll.answers || []) lines.push('▫️ ' + (a.text || ''));
    return { type: 'notice', text: lines.join('\n') };
  }
  if (media._ === 'messageMediaGeo' && media.geo) {
    return { type: 'notice', text: '📍 موقعیت مکانی: ' + media.geo.lat + ', ' + media.geo.long + '\nhttps://maps.google.com/?q=' + media.geo.lat + ',' + media.geo.long };
  }
  if (media._ === 'messageMediaVenue') {
    return { type: 'notice', text: '📍 ' + (media.title || 'مکان') + ' — ' + (media.address || '') };
  }
  if (media._ === 'messageMediaContact') {
    return { type: 'notice', text: '👤 مخاطب: ' + (media.first_name || '') + ' ' + (media.last_name || '') + '\n📞 ' + (media.phone_number || '') };
  }
  if (media._ === 'messageMediaGame' && media.game) {
    return { type: 'notice', text: '🎮 ' + (media.game.title || 'بازی') + '\n' + (media.game.description || '') };
  }
  if (media._ === 'messageMediaInvoice') {
    return { type: 'notice', text: '🧾 ' + (media.title || '') + '\n' + (media.description || '') };
  }
  if (media._ === 'messageMediaUnsupported') {
    return { type: 'notice', text: '⚠️ نوع رسانه پشتیبانی نمی‌شود' };
  }
  // messageMediaWebPage / messageMediaEmpty / others → text only
  return null;
}

function fmtSize(n) {
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

/* ---------------- media sending ---------------- */

function jsonLocToTl(loc) {
  return {
    kind: loc.kind,
    id: loc.id,
    access_hash: loc.access_hash,
    file_reference: typeof loc.file_reference === 'string' ? b64decode(loc.file_reference) : loc.file_reference,
    thumb_size: loc.thumb_size || '',
  };
}
function jsonLocFromTl(loc) {
  return {
    kind: loc.kind,
    id: String(loc.id),
    access_hash: String(loc.access_hash),
    file_reference: b64encode(loc.file_reference),
    thumb_size: loc.thumb_size || '',
  };
}

function normalizeChunkSize(n) {
  n = Number(n) || 1048576;
  n = Math.max(4096, Math.min(n, 1048576));
  return n - (n % 1024);
}

async function mediaStreamSend(env, session, state, action, fields, file, subBudget, notes) {
  const token = state.baleToken;
  const chunk = normalizeChunkSize(state.chunkSize);
  if (!file.size || file.size <= 0) {
    // unknown size → buffer then send
    const parts = [];
    let got = 0;
    let limit = chunk;
    while (true) {
      const res = await eitaaInvoke(encGetFile(jsonLocToTl(action.loc), got, limit), { session, pool: 'download', subBudget });
      const b = res.bytes || new Uint8Array(0);
      if (!b.length) break;
      parts.push(b);
      got += b.length;
      if (b.length < limit) break;
      if (got > BALE_MAX_FILE + 1024 * 1024) throw new Error('file too large');
    }
    const all = concatBytes(parts, got);
    file.size = all.length;
    return baleSendBuffered(token, action.method, fields, file, all, subBudget);
  }

  const up = baleStartUpload(token, action.method, fields, file, subBudget);
  let got = 0;
  try {
    while (got < file.size) {
      const limit = normalizeChunkSize(state.chunkSize);
      const res = await eitaaInvoke(encGetFile(jsonLocToTl(action.loc), got, limit), { session, pool: 'download', subBudget });
      const b = res.bytes || new Uint8Array(0);
      if (!b.length) throw new ShortFileError(got);
      up.write(b);
      got += b.length;
      if (b.length < limit) {
        if (got < file.size) {
          // server silently capped the chunk size — adapt and continue
          const cap = b.length - (b.length % 1024);
          if (cap >= 4096 && cap < limit) {
            state.chunkSize = cap;
            state._dirty = true;
            notes.push('اندازه‌ی دریافت فایل روی ' + cap + ' تنظیم شد');
            continue;
          }
          throw new ShortFileError(got);
        }
        break;
      }
    }
    if (got < file.size) throw new ShortFileError(got);
    up.end();
    return await up.promise;
  } catch (e) {
    up.abort(e);
    throw e;
  }
}

function concatBytes(parts, total) {
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

async function sendMediaAction(env, session, state, ch, action, subBudget, notes) {
  const token = state.baleToken;
  if (action.size > BALE_MAX_FILE) {
    await baleSendText(token, ch.bale,
      '⚠️ حجم فایل «' + action.filename + '» (' + fmtSize(action.size) + ') بیشتر از سقف بله (۵۰ مگابایت) است و ارسال نشد.' +
      (action.caption ? '\n\n' + renderEntities(action.caption, action.entities).slice(0, 3000) : ''),
      subBudget);
    return;
  }
  let captionMd = renderEntities(action.caption || '', action.entities);
  const parts = captionMd.length > 4000 ? splitText(captionMd, 4000) : [captionMd];
  const overflow = parts.slice(1);
  captionMd = parts[0];

  for (let attempt = 0; attempt < 3; attempt++) {
    const fields = { chat_id: ch.bale };
    if (captionMd) fields.caption = captionMd;
    const file = { field: action.field, filename: action.filename, mime: action.mime, size: action.size };
    try {
      if (action.cached) {
        await baleSendBuffered(token, action.method, fields, file, action.cached, subBudget);
      } else {
        await mediaStreamSend(env, session, state, action, fields, file, subBudget, notes);
      }
      for (const t of overflow) await baleSendText(token, ch.bale, t, subBudget);
      return;
    } catch (e) {
      if (e instanceof BaleError && e.isParseError && attempt === 0) {
        captionMd = sanitizePlain(captionMd);
        continue;
      }
      if (e instanceof ShortFileError && attempt < 2) {
        action.size = e.actual;
        file.size = e.actual;
        continue;
      }
      if (e instanceof ChunkCapError && attempt < 2) {
        state.chunkSize = normalizeChunkSize(e.cap);
        state._dirty = true;
        continue;
      }
      throw e;
    }
  }
}

/* ---------------- big-file job queue (staged across ticks) ---------------- */

async function loadJob(env) {
  const raw = await env.MIRROR.get(KV_JOB);
  return raw ? JSON.parse(raw) : null;
}
async function saveJob(env, job) {
  if (job) await env.MIRROR.put(KV_JOB, JSON.stringify(job));
  else await env.MIRROR.delete(KV_JOB);
}
function jobPartKey(job, i) {
  return 'jobpart:' + job.id + ':' + i;
}

async function runJob(env, session, state, job, subBudget, notes) {
  const token = state.baleToken;
  const size = job.file.size;
  let got = job.got || 0;
  let partIndex = job.parts || 0;
  let buf = [];
  let bufLen = 0;
  try {
    while (got < size) {
      if (subBudget.external <= 3) break;
      const limit = normalizeChunkSize(job.chunkSize);
      const res = await eitaaInvoke(encGetFile(jsonLocToTl(job.loc), got, limit), { session, pool: 'download', subBudget });
      const b = res.bytes || new Uint8Array(0);
      if (!b.length) throw new ShortFileError(got);
      buf.push(b);
      bufLen += b.length;
      got += b.length;
      if (b.length < limit && got < size) {
        const cap = b.length - (b.length % 1024);
        if (cap >= 4096) {
          job.chunkSize = cap;
          state.chunkSize = cap;
          state._dirty = true;
        }
      }
      if (bufLen >= JOB_PART_MAX) {
        await env.MIRROR.put(jobPartKey(job, partIndex), concatBytes(buf, bufLen));
        partIndex++;
        buf = [];
        bufLen = 0;
      }
    }
    if (bufLen) {
      await env.MIRROR.put(jobPartKey(job, partIndex), concatBytes(buf, bufLen));
      partIndex++;
      buf = [];
      bufLen = 0;
    }
    if (got >= size) {
      const up = baleStartUpload(token, job.method, job.fields, job.file, subBudget);
      try {
        for (let i = 0; i < partIndex; i++) {
          const v = await env.MIRROR.get(jobPartKey(job, i), 'arrayBuffer');
          if (!v) throw new Error('missing job part ' + i);
          up.write(new Uint8Array(v));
          await env.MIRROR.delete(jobPartKey(job, i));
        }
        up.end();
        await up.promise;
      } catch (e) {
        up.abort(e);
        throw e;
      }
      await saveJob(env, null);
      notes.push('فایل بزرگ «' + job.file.filename + '» ارسال شد');
      return true;
    }
    job.got = got;
    job.parts = partIndex;
    job.chunkSize = normalizeChunkSize(job.chunkSize);
    await saveJob(env, job);
    return false;
  } catch (e) {
    job.got = got;
    job.parts = partIndex;
    await saveJob(env, job);
    throw e;
  }
}

function buildJob(ch, action, fields, file) {
  return {
    id: ch.id + ':' + (action.msgId || Date.now()),
    chId: ch.id,
    method: action.method,
    fields,
    file,
    loc: jsonLocFromTl(jsonLocToTl(action.loc)),
    chunkSize: 1048576,
    got: 0,
    parts: 0,
  };
}

/* ---------------- per-message processing ---------------- */

async function processMessage(env, session, state, ch, msg, subBudget, notes) {
  const actions = planMessage(msg);
  for (const action of actions) {
    if (action.type === 'text') {
      await baleSendText(state.baleToken, ch.bale, renderEntities(action.text, action.entities), subBudget);
    } else if (action.type === 'notice') {
      await baleSendText(state.baleToken, ch.bale, action.text, subBudget);
    } else if (action.type === 'media') {
      action.msgId = msg.id;
      const estimated = Math.ceil((action.size || 0) / normalizeChunkSize(state.chunkSize)) + 2;
      if (!action.cached && action.size > 0 && estimated > subBudget.external - 2) {
        // too big for the remaining subrequest budget → stage across ticks
        const captionMd = renderEntities(action.caption || '', action.entities);
        const fields = { chat_id: ch.bale };
        if (captionMd) fields.caption = captionMd.slice(0, 4000);
        const file = { field: action.field, filename: action.filename, mime: action.mime, size: action.size };
        await saveJob(env, buildJob(ch, action, fields, file));
        notes.push('فایل بزرگ «' + action.filename + '» در صف چندمرحله‌ای قرار گرفت');
        return; // cursor still advances; job finishes on later ticks
      }
      await sendMediaAction(env, session, state, ch, action, subBudget, notes);
    }
  }
}

/* ---------------- channel tick ---------------- */

async function processChannel(env, session, state, ch, subBudget, notes) {
  if (!ch.resolved) {
    ch.resolved = await resolveChannel(env, session, ch, subBudget);
    if (ch.resolved.title) ch.title = ch.resolved.title;
    await saveState(env, state);
    notes.push('کانال ایتا «' + ch.eitaa + '» شناسایی شد: ' + (ch.resolved.title || ch.resolved.id));
  }
  const cursorKey = 'cur:' + ch.id;
  let cursor = Number((await env.MIRROR.get(cursorKey)) || 0);

  const collected = [];
  let reachedCursor = false;
  let offsetId = 0;
  for (let page = 0; page < 6 && subBudget.external > 4; page++) {
    const r = await eitaaInvoke(
      encGetHistory(ch.resolved, { offset_id: offsetId, offset_date: 0, add_offset: 0, limit: 100, max_id: 0, min_id: 0 }),
      { session, subBudget }
    );
    const msgs = (r.messages || []).filter((m) => m && m._ === 'message');
    if (!msgs.length) break;
    let minId = Infinity;
    for (const m of msgs) {
      if (m.id < minId) minId = m.id;
      if (m.id > cursor) collected.push(m);
    }
    if (minId <= cursor || msgs.length < 100) {
      reachedCursor = true;
      break;
    }
    offsetId = minId;
  }

  collected.sort((a, b) => a.id - b.id);
  if (collected.length && !reachedCursor && collected[0].id > cursor + 1) {
    notes.push('کانال ' + ch.eitaa + ': پیام‌های قدیمی‌تر از شماره‌ی ' + collected[0].id + ' پرشدند (حجم بالای پیام‌های جدید)');
    await pushLog(env, 'gap in ' + ch.eitaa + ': skipped ids < ' + collected[0].id, true);
  }

  const fails = await loadFails(env);
  for (const m of collected) {
    if (subBudget.external <= 2) break;
    try {
      await processMessage(env, session, state, ch, m, subBudget, notes);
      if (fails[ch.id + ':' + m.id]) {
        delete fails[ch.id + ':' + m.id];
        await saveFails(env, fails);
      }
    } catch (e) {
      const key = ch.id + ':' + m.id;
      fails[key] = (fails[key] || 0) + 1;
      await saveFails(env, fails);
      notes.push('خطا در ارسال پیام ' + m.id + ' کانال ' + ch.eitaa + ': ' + (e && e.message));
      await pushLog(env, 'msg ' + ch.eitaa + '/' + m.id + ' (try ' + fails[key] + '): ' + (e && e.message), true);
      if (fails[key] >= 3) {
        notes.push('پیام ' + m.id + ' کانال ' + ch.eitaa + ' پس از ۳ تلاش ناموفق رد شد');
        delete fails[key];
        await saveFails(env, fails);
      } else {
        continue; // do not advance cursor → retried next tick
      }
    }
    cursor = m.id;
    await env.MIRROR.put(cursorKey, String(cursor));
  }
  return cursor;
}

async function loadFails(env) {
  try {
    return JSON.parse((await env.MIRROR.get('fails')) || '{}');
  } catch (e) {
    return {};
  }
}
async function saveFails(env, fails) {
  await env.MIRROR.put('fails', JSON.stringify(fails));
}

/* ---------------- the tick ---------------- */

async function runTick(env, opts) {
  const state = await loadState(env);
  if (!state || !state.session || !state.baleToken) return { skipped: true };
  const subBudget = { external: SUBREQ_BUDGET };
  const notes = [];
  const session = state.session;
  session.onTokenChange = async (token) => {
    state.session.token = token;
    await saveState(env, state);
  };

  try {
    // 1) resume a staged big-file job if any
    const job = await loadJob(env);
    if (job) {
      const ch = (state.channels || []).find((c) => c.id === job.chId);
      if (!ch) {
        await saveJob(env, null);
      } else {
        try {
          await runJob(env, session, state, job, subBudget, notes);
        } catch (e) {
          notes.push('خطا در ارسال فایل بزرگ: ' + (e && e.message));
          await pushLog(env, 'job: ' + (e && e.message), true);
        }
      }
    }

    // 2) channels
    for (const ch of state.channels || []) {
      if (subBudget.external <= 3) break;
      if (!state.baleToken) break;
      try {
        await processChannel(env, session, state, ch, subBudget, notes);
      } catch (e) {
        const msg = String((e && e.message) || e);
        notes.push('خطا در کانال ' + ch.eitaa + ': ' + msg);
        await pushLog(env, 'channel ' + ch.eitaa + ': ' + msg, true);
        if (e instanceof EitaaRpcError && (e.code === 401 || /AUTH|LOGIN|SESSION/i.test(e.text))) {
          await notifyAdmin(env, state, '⛔ نشست ایتا نامعتبر شد (' + e.text + ') — لازم است دوباره از صفحه‌ی راه‌اندازی وارد شوید.');
        }
      }
    }
    if (state._dirty) {
      delete state._dirty;
      await saveState(env, state);
    }
    await pushStatus(env, { ok: true, notes: notes.slice(-5), left: subBudget.external });
  } catch (e) {
    await pushStatus(env, { ok: false, error: String((e && e.message) || e) });
    throw e;
  }
  return { notes };
}

let _adminThrottle = 0;
async function notifyAdmin(env, state, text) {
  if (!state.adminChat || !state.baleToken) return;
  const now = Date.now();
  if (now - _adminThrottle < 10 * 60 * 1000) return;
  _adminThrottle = now;
  try {
    await baleSendText(state.baleToken, state.adminChat, text, null);
  } catch (e) {
    /* ignore */
  }
}
