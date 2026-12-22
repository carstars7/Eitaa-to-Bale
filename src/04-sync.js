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

function shortErr(file, actual) {
  const e = new ShortFileError(actual);
  e.file = file;
  return e;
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

/* ---------------- tick lock ----------------
 * Cron invocations are NOT serialized by the runtime: when a tick runs longer
 * than 60s (large media), the next tick would start in parallel, see the same
 * messages above the cursor and send them twice. A short-lived KV lock makes
 * overlapping ticks skip instead. It is only written on ticks that actually
 * have work (KV free plan: 1,000 writes/day).
 */
const TICK_LOCK = 'lock:tick';
const LOCK_TTL_MS = 5 * 60 * 1000;
const LOCK_REFRESH_MS = 2 * 60 * 1000;
let _lockHeldSince = 0;

async function acquireTickLock(env) {
  const now = Date.now();
  try {
    const raw = await env.MIRROR.get(TICK_LOCK);
    if (raw && now - (Number(raw) || 0) < LOCK_TTL_MS) return false;
    await env.MIRROR.put(TICK_LOCK, String(now), { expirationTtl: Math.ceil(LOCK_TTL_MS / 1000) + 60 });
    _lockHeldSince = now;
    return true;
  } catch (e) {
    return true; // KV hiccups must never stop the mirror
  }
}

async function touchTickLock(env) {
  if (!_lockHeldSince) return;
  const now = Date.now();
  if (now - _lockHeldSince < LOCK_REFRESH_MS) return;
  _lockHeldSince = now;
  try {
    await env.MIRROR.put(TICK_LOCK, String(now), { expirationTtl: Math.ceil(LOCK_TTL_MS / 1000) + 60 });
  } catch (e) {
    /* ignore */
  }
}

async function releaseTickLock(env) {
  _lockHeldSince = 0;
  try {
    await env.MIRROR.delete(TICK_LOCK);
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

/* ---------------- unit grouping / mirror map ---------------- */

function groupedIdOf(m) {
  const g = m.grouped_id;
  if (g == null) return null;
  const s = String(g);
  return s && s !== '0' ? s : null;
}

/** Split ascending-sorted messages into units: albums (same grouped_id) and singles. */
function groupUnits(msgs) {
  const units = [];
  let cur = null;
  for (const m of msgs) {
    const gid = groupedIdOf(m);
    if (cur && gid && cur.gid === gid) {
      cur.msgs.push(m);
      continue;
    }
    cur = { gid, msgs: [m] };
    units.push(cur);
  }
  return units;
}

function mediaSigOf(m) {
  const md = m.media;
  if (!md) return '';
  if (md._ === 'messageMediaPhoto' && md.photo) return 'p:' + String(md.photo.id);
  if (md._ === 'messageMediaDocument' && md.document) return 'd:' + String(md.document.id);
  return md._ || '';
}

function editDateOf(m) {
  return Number(m.edit_date || 0) || 0;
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

async function downloadToBuffer(env, session, state, action, subBudget, cap) {
  const parts = [];
  let got = 0;
  let limit = normalizeChunkSize(state.chunkSize);
  while (true) {
    const res = await eitaaInvoke(encGetFile(jsonLocToTl(action.loc), got, limit), { session, pool: 'download', subBudget });
    const b = res.bytes || new Uint8Array(0);
    if (!b.length) break;
    parts.push(b);
    got += b.length;
    if (b.length < limit) break;
    if (got > cap) throw new Error('file too large (' + fmtSize(got) + ')');
  }
  return concatBytes(parts, got);
}

/** Stream one Eitaa file (f = {plan, size}) into an open multipart upload. */
async function downloadIntoUpload(env, session, state, f, up, notes, subBudget) {
  let got = 0;
  const size = f.size;
  while (got < size) {
    const limit = normalizeChunkSize(state.chunkSize);
    const res = await eitaaInvoke(encGetFile(jsonLocToTl(f.plan.loc), got, limit), { session, pool: 'download', subBudget });
    const b = res.bytes || new Uint8Array(0);
    if (!b.length) throw new ShortFileError(got);
    up.write(b);
    got += b.length;
    if (b.length < limit) {
      if (got < size) {
        // server silently capped the chunk size — adapt and continue
        const cap = b.length - (b.length % 1024);
        if (cap >= 4096 && cap < limit) {
          state.chunkSize = cap;
          state._dirty = true;
          notes.push('اندازه‌ی دریافت فایل روی ' + cap + ' تنظیم شد');
          continue;
        }
        throw shortErr(f, got);
      }
      break;
    }
  }
  if (got < size) throw shortErr(f, got);
  return got;
}

async function mediaStreamSend(env, session, state, action, fields, file, subBudget, notes) {
  const token = state.baleToken;
  if (!file.size || file.size <= 0) {
    // unknown size → buffer then send
    const all = await downloadToBuffer(env, session, state, action, subBudget, BALE_MAX_FILE + 1024 * 1024);
    file.size = all.length;
    return baleSendBuffered(token, action.method, fields, file, all, subBudget);
  }
  const up = baleStartUpload(token, action.method, fields, file, subBudget);
  try {
    await downloadIntoUpload(env, session, state, { plan: action, size: file.size }, up, notes, subBudget);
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

async function sendMediaAction(env, session, state, ch, action, subBudget, notes, out, noCaption) {
  const token = state.baleToken;
  if (action.size > BALE_MAX_FILE) {
    return await baleSendText(token, ch.bale,
      '⚠️ حجم فایل «' + action.filename + '» (' + fmtSize(action.size) + ') بیشتر از سقف بله (۵۰ مگابایت) است و ارسال نشد.' +
      (action.caption && !noCaption ? '\n\n' + renderEntities(action.caption, action.entities).slice(0, 3000) : ''),
      subBudget, null, out);
  }
  let captionMd = noCaption ? '' : renderEntities(action.caption || '', action.entities);
  const parts = captionMd.length > 4000 ? splitText(captionMd, 4000) : [captionMd];
  const overflow = parts.slice(1);
  captionMd = parts[0];

  for (let attempt = 0; attempt < 3; attempt++) {
    const fields = { chat_id: ch.bale };
    if (captionMd) fields.caption = captionMd;
    const file = { field: action.field, filename: action.filename, mime: action.mime, size: action.size };
    try {
      let r;
      if (action.cached) {
        r = await baleSendBuffered(token, action.method, fields, file, action.cached, subBudget);
      } else {
        r = await mediaStreamSend(env, session, state, action, fields, file, subBudget, notes);
      }
      if (out && r) out.push(r);
      for (const t of overflow) {
        try {
          await baleSendText(token, ch.bale, t, subBudget, null, out);
        } catch (e2) {
          // media is already delivered — a tail failure must not re-send it
          notes.push('خطا در ارسال ادامه‌ی متن: ' + (e2 && e2.message));
        }
      }
      return r;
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
function jobPartKey(job, fi, i) {
  // multi-file jobs key parts per file; single-file jobs keep the legacy flat keys
  return job.files.length > 1 ? 'jobpart:' + job.id + ':' + fi + ':' + i : 'jobpart:' + job.id + ':' + i;
}

function normalizeJob(job) {
  if (job && job.file && !job.files) {
    job.files = [{ ...job.file, loc: job.loc, got: job.got || 0, parts: job.parts || 0 }];
    job.kind = job.kind || 'media';
    delete job.file;
    delete job.loc;
    delete job.got;
    delete job.parts;
  }
  return job;
}

/** Download one job file's remaining bytes into KV parts. Returns true when complete. */
async function stageFile(env, session, state, job, fi, subBudget, notes) {
  const jf = job.files[fi];
  let got = jf.got || 0;
  let partIndex = jf.parts || 0;
  let buf = [];
  let bufLen = 0;
  const flush = async () => {
    if (bufLen) {
      await env.MIRROR.put(jobPartKey(job, fi, partIndex), concatBytes(buf, bufLen));
      partIndex++;
      buf = [];
      bufLen = 0;
    }
  };
  try {
    while (got < jf.size) {
      if (subBudget.external <= 3) break;
      const limit = normalizeChunkSize(job.chunkSize);
      const res = await eitaaInvoke(encGetFile(jsonLocToTl(jf.loc), got, limit), { session, pool: 'download', subBudget });
      const b = res.bytes || new Uint8Array(0);
      if (!b.length) throw new ShortFileError(got);
      buf.push(b);
      bufLen += b.length;
      got += b.length;
      if (b.length < limit && got < jf.size) {
        const cap = b.length - (b.length % 1024);
        if (cap >= 4096) {
          job.chunkSize = cap;
          state.chunkSize = cap;
          state._dirty = true;
        }
      }
      if (bufLen >= JOB_PART_MAX) await flush();
    }
    await flush();
  } catch (e) {
    try {
      await flush();
    } catch (e2) {
      /* keep progress consistent on a best-effort basis */
    }
    jf.got = got;
    jf.parts = partIndex;
    throw e;
  }
  jf.got = got;
  jf.parts = partIndex;
  return got >= jf.size;
}

async function runJob(env, session, state, jobIn, subBudget, notes) {
  const job = normalizeJob(jobIn);
  const token = state.baleToken;
  try {
    let allDone = true;
    for (let fi = 0; fi < job.files.length; fi++) {
      if (!(await stageFile(env, session, state, job, fi, subBudget, notes))) {
        allDone = false;
        break;
      }
    }
    if (allDone) {
      const up = baleStartUpload(
        token,
        job.method,
        job.fields,
        job.files.map((jf) => ({ field: jf.field, filename: jf.filename, mime: jf.mime, size: jf.size })),
        subBudget
      );
      try {
        for (let fi = 0; fi < job.files.length; fi++) {
          for (let p = 0; p < job.files[fi].parts; p++) {
            const v = await env.MIRROR.get(jobPartKey(job, fi, p), 'arrayBuffer');
            if (!v) throw new Error('missing job part ' + fi + ':' + p);
            up.write(new Uint8Array(v));
            await env.MIRROR.delete(jobPartKey(job, fi, p));
          }
          if (fi < job.files.length - 1) up.nextFile();
        }
        up.end();
        await up.promise;
      } catch (e) {
        up.abort(e);
        throw e;
      }
      await saveJob(env, null);
      notes.push(job.kind === 'album' ? 'آلبوم بزرگ ارسال شد' : 'فایل بزرگ «' + job.files[0].filename + '» ارسال شد');
      return true;
    }
    job.chunkSize = normalizeChunkSize(job.chunkSize);
    await saveJob(env, job);
    return false;
  } catch (e) {
    await saveJob(env, job);
    throw e;
  }
}

function buildJob(ch, action, fields, file) {
  return {
    id: ch.id + ':' + (action.msgId || Date.now()),
    chId: ch.id,
    kind: 'media',
    method: action.method,
    fields,
    files: [{ ...file, loc: jsonLocFromTl(jsonLocToTl(action.loc)), got: 0, parts: 0 }],
    chunkSize: 1048576,
  };
}

function buildAlbumJob(ch, unitId, fields, files) {
  return {
    id: ch.id + ':' + unitId,
    chId: ch.id,
    kind: 'album',
    method: 'sendMediaGroup',
    fields,
    files,
    chunkSize: 1048576,
  };
}

/* ---------------- per-message processing ---------------- */

async function processMessage(env, session, state, ch, msg, subBudget, notes, opts) {
  opts = opts || {};
  const actions = planMessage(msg);
  const out = [];
  let mediaActions = 0;
  for (let ai = 0; ai < actions.length; ai++) {
    const action = actions[ai];
    try {
    if (action.type === 'text') {
      if (opts.noText) continue;
      await baleSendText(state.baleToken, ch.bale, renderEntities(action.text, action.entities), subBudget, null, out);
    } else if (action.type === 'notice') {
      if (opts.noText) continue;
      await baleSendText(state.baleToken, ch.bale, action.text, subBudget, null, out);
    } else if (action.type === 'media') {
      mediaActions++;
      action.msgId = msg.id;
      if (opts.noCaption) {
        action.caption = '';
        action.entities = null;
      }
      const estimated = Math.ceil((action.size || 0) / normalizeChunkSize(state.chunkSize)) + 2;
      if (!action.cached && action.size > 0 && estimated > subBudget.external - 2) {
        // too big for the remaining subrequest budget → stage across ticks
        const captionMd = renderEntities(action.caption || '', action.entities);
        const fields = { chat_id: ch.bale };
        if (captionMd) fields.caption = captionMd.slice(0, 4000);
        const file = { field: action.field, filename: action.filename, mime: action.mime, size: action.size };
        await saveJob(env, buildJob(ch, action, fields, file));
        notes.push('فایل بزرگ «' + action.filename + '» در صف چندمرحله‌ای قرار گرفت');
        continue; // cursor still advances; job finishes on later ticks
      }
      await sendMediaAction(env, session, state, ch, action, subBudget, notes, out);
    }
    } catch (e) {
      // Only the FIRST action failing retries the unit (nothing sent yet).
      // A later failure must not re-send the earlier, already-delivered parts.
      if (ai === 0) throw e;
      notes.push('خطا در ارسال بخشی از پیام ' + msg.id + ': ' + (e && e.message));
      await pushLog(env, 'msg part ' + ch.eitaa + '/' + msg.id + ': ' + (e && e.message), true);
    }
  }
  const ids = out.map((r) => (r && r.message_id) != null ? r.message_id : null).filter((x) => x != null);
  let kind = 'text';
  if (mediaActions && actions.length === 1) kind = 'media';
  else if (mediaActions || actions.length > 1) kind = 'multi';
  return { ids, kind };
}

async function processSingle(env, session, state, ch, msg, subBudget, notes) {
  const rec = await processMessage(env, session, state, ch, msg, subBudget, notes);
  return {
    k: rec.kind,
    c: msg.id,
    cb: rec.ids[0] || 0,
    b: { [String(msg.id)]: rec.ids },
  };
}

/** Mirror one album unit (messages sharing grouped_id) as a Bale media group. */
async function processAlbum(env, session, state, ch, msgs, subBudget, notes) {
  const items = [];
  const others = [];
  let captionMsg = null;
  const extraTexts = [];
  for (const m of msgs) {
    const plan = planMedia(m);
    const eligible = plan && !plan.type && (plan.method === 'sendPhoto' || plan.method === 'sendVideo');
    if (eligible) items.push({ plan, msg: m });
    else others.push(m);
    const txt = (m.message || '').trim();
    if (txt && !captionMsg) captionMsg = m;
    else if (txt) extraTexts.push(m);
  }

  const entry = { k: 'album', c: captionMsg ? captionMsg.id : 0, cb: 0, b: {}, m: {} };
  for (const m of msgs) {
    entry.b[String(m.id)] = [];
    entry.m[String(m.id)] = mediaSigOf(m);
  }

  if (!items.length) {
    // nothing groupable (e.g. an album of GIFs/documents) → plain per-message flow
    entry.k = 'multi';
    for (const m of msgs) {
      const rec = await processMessage(env, session, state, ch, m, subBudget, notes);
      entry.b[String(m.id)] = rec.ids;
    }
    entry.cb = (entry.b[String(msgs[0].id)] || [])[0] || 0;
    return entry;
  }

  // 1) the media groups first (max 10 items per Bale media group) — primary content.
  //    Sending them before the loose members keeps retries idempotent: if the group
  //    send fails, nothing else has been delivered yet and the unit can retry clean.
  const groups = [];
  for (let i = 0; i < items.length; i += 10) groups.push(items.slice(i, i + 10));
  for (let gi = 0; gi < groups.length; gi++) {
    const cap = gi === 0 && captionMsg ? renderEntities(captionMsg.message || '', captionMsg.entities).slice(0, 4000) : '';
    try {
      const ids = await sendAlbumGroup(env, session, state, ch, groups[gi], cap, subBudget, notes);
      groups[gi].forEach((it, i) => {
        const bid = ids && ids[i] != null ? ids[i] : 0;
        if (bid) entry.b[String(it.msg.id)].push(bid);
      });
      if (gi === 0 && ids && ids[0] != null) entry.cb = ids[0];
    } catch (e) {
      if (gi === 0) throw e; // main group failed → retry whole unit (nothing else sent yet)
      notes.push('خطا در ارسال بخشی از آلبوم: ' + (e && e.message)); // never re-send group 0
      await pushLog(env, 'album part: ' + (e && e.message), true);
    }
  }

  // 2) non-groupable members (GIF, audio, notice, oversized photos) — best effort
  for (const m of others) {
    const plan = planMedia(m);
    try {
      if (plan && plan.type === 'notice') {
        const out = [];
        await baleSendText(state.baleToken, ch.bale, plan.text, subBudget, null, out);
        for (const r of out) if (r && r.message_id != null) entry.b[String(m.id)].push(r.message_id);
      } else if (plan && plan.method) {
        const out = [];
        await sendMediaAction(env, session, state, ch, { ...plan, caption: '', entities: null, msgId: m.id }, subBudget, notes, out, true);
        for (const r of out) if (r && r.message_id != null) entry.b[String(m.id)].push(r.message_id);
      }
      // pure-text members: their text becomes the album caption or an extra text below
    } catch (e) {
      notes.push('خطا در ارسال بخشی از آلبوم («' + (plan && plan.filename) + '»): ' + (e && e.message));
      await pushLog(env, 'album member ' + m.id + ': ' + (e && e.message), true);
    }
  }

  // 3) leftover texts of non-caption members — best effort
  for (const m of extraTexts) {
    try {
      const out = [];
      await baleSendText(state.baleToken, ch.bale, renderEntities(m.message || '', m.entities), subBudget, null, out);
      for (const r of out) if (r && r.message_id != null) entry.b[String(m.id)].push(r.message_id);
    } catch (e) {
      notes.push('خطا در ارسال متن تکمیلی آلبوم: ' + (e && e.message));
    }
  }
  return entry;
}

/** Send one group of photo/video items as a single Bale sendMediaGroup call. */
async function sendAlbumGroup(env, session, state, ch, items, captionMd, subBudget, notes) {
  const files = items.map((it, i) => ({
    field: 'f' + i,
    filename: it.plan.filename,
    mime: it.plan.mime,
    size: it.plan.cached ? it.plan.cached.length : Number(it.plan.size) || 0,
    plan: it.plan,
  }));
  for (const f of files) {
    if (!f.size && !f.plan.cached) {
      // unknown size → buffer in memory first (albums must know sizes for Content-Length)
      const all = await downloadToBuffer(env, session, state, f.plan, subBudget, BALE_MAX_FILE);
      f.plan.cached = all;
      f.size = all.length;
    }
  }
  const media = items.map((it, i) => {
    const o = { type: it.plan.method === 'sendVideo' ? 'video' : 'photo', media: 'attach://f' + i };
    if (i === 0 && captionMd) o.caption = captionMd;
    return o;
  });
  const fields = { chat_id: ch.bale, media: JSON.stringify(media) };

  const chunk = normalizeChunkSize(state.chunkSize);
  let chunksNeeded = 1;
  for (const f of files) {
    if (f.plan.cached) continue;
    chunksNeeded += Math.ceil((f.size || 0) / chunk) + 1;
  }
  const hasCached = files.some((f) => f.plan.cached);
  if (chunksNeeded > subBudget.external - 2 && !hasCached) {
    await saveJob(env, buildAlbumJob(ch, items[0].msg.id, fields,
      files.map((f) => ({ field: f.field, filename: f.filename, mime: f.mime, size: f.size, loc: jsonLocFromTl(jsonLocToTl(f.plan.loc)), got: 0, parts: 0 }))));
    notes.push('آلبوم در صف چندمرحله‌ای قرار گرفت');
    return null;
  }
  return await albumStreamSend(env, session, state, ch, fields, files, subBudget, notes);
}

async function albumStreamSend(env, session, state, ch, fields, files, subBudget, notes) {
  const token = state.baleToken;
  let mediaJson = fields.media;
  for (let attempt = 0; attempt < 3; attempt++) {
    const up = baleStartUpload(
      token,
      'sendMediaGroup',
      { chat_id: ch.bale, media: mediaJson },
      files.map((f) => ({ field: f.field, filename: f.filename, mime: f.mime, size: f.size })),
      subBudget
    );
    try {
      for (const f of files) {
        if (f.plan.cached) {
          up.write(f.plan.cached);
          f.size = f.plan.cached.length;
        } else {
          await downloadIntoUpload(env, session, state, f, up, notes, subBudget);
        }
        up.nextFile();
      }
      up.end();
      const res = await up.promise;
      return (res || []).map((x) => (x && x.message_id) != null ? x.message_id : 0);
    } catch (e) {
      up.abort(e);
      if (e instanceof ShortFileError && attempt < 2) {
        if (e.file) e.file.size = e.actual;
        continue;
      }
      if (e instanceof ChunkCapError && attempt < 2) {
        state.chunkSize = normalizeChunkSize(e.cap);
        state._dirty = true;
        continue;
      }
      if (e instanceof BaleError && e.isParseError && attempt === 0) {
        try {
          const arr = JSON.parse(mediaJson);
          for (const item of arr) if (item.caption) item.caption = sanitizePlain(item.caption);
          mediaJson = JSON.stringify(arr);
        } catch (e2) {
          /* keep original */
        }
        continue;
      }
      throw e;
    }
  }
  throw new Error('album send failed');
}

/* ---------------- channel tick ---------------- */

async function processChannel(env, session, state, ch, subBudget, notes, acquire) {
  if (!ch.resolved) {
    ch.resolved = await resolveChannel(env, session, ch, subBudget);
    if (ch.resolved.title) ch.title = ch.resolved.title;
    await saveState(env, state);
    notes.push('کانال ایتا «' + ch.eitaa + '» شناسایی شد: ' + (ch.resolved.title || ch.resolved.id));
  }
  const cursorKey = 'cur:' + ch.id;
  let cursor = Number((await env.MIRROR.get(cursorKey)) || 0);

  const collected = [];
  const collectedIds = new Set();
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
      // dedup: overlapping page boundaries must never enqueue a message twice
      if (m.id > cursor && !collectedIds.has(m.id)) {
        collected.push(m);
        collectedIds.add(m.id);
      }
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

  const hkey = 'hmap:' + ch.id;
  let hmap = {};
  try {
    hmap = JSON.parse((await env.MIRROR.get(hkey)) || '{}');
  } catch (e) {
    hmap = {};
  }
  let hmapDirty = false;

  if (collected.length && acquire && !(await acquire())) {
    // another (slower) invocation is still mirroring this data — skip so the
    // same messages are not sent twice; its cursor write will cover them.
    notes.push('اجرای قبلی هنوز در حال پردازش است — برای جلوگیری از ارسال تکراری، این نوبت رد شد');
    return cursor;
  }

  const fails = await loadFails(env);
  const units = groupUnits(collected);
  for (const unit of units) {
    if (subBudget.external <= 2) break;
    await touchTickLock(env);
    const failKey = ch.id + ':' + unit.msgs[0].id;
    try {
      const rec = unit.gid && unit.msgs.length > 1
        ? await processAlbum(env, session, state, ch, unit.msgs, subBudget, notes)
        : await processSingle(env, session, state, ch, unit.msgs[0], subBudget, notes);
      for (const m of unit.msgs) {
        hmap[String(m.id)] = {
          e: editDateOf(m),
          k: rec.k,
          c: rec.c,
          cb: rec.cb,
          b: rec.b[String(m.id)] || [],
          m: mediaSigOf(m),
        };
      }
      hmapDirty = true;
      for (const m of unit.msgs) {
        if (fails[ch.id + ':' + m.id]) {
          delete fails[ch.id + ':' + m.id];
          await saveFails(env, fails);
        }
      }
    } catch (e) {
      fails[failKey] = (fails[failKey] || 0) + 1;
      await saveFails(env, fails);
      notes.push('خطا در ارسال پیام ' + unit.msgs[0].id + ' کانال ' + ch.eitaa + ': ' + (e && e.message));
      await pushLog(env, 'msg ' + ch.eitaa + '/' + unit.msgs[0].id + ' (try ' + fails[failKey] + '): ' + (e && e.message), true);
      if (fails[failKey] >= 3) {
        notes.push('پیام ' + unit.msgs[0].id + ' کانال ' + ch.eitaa + ' پس از ۳ تلاش ناموفق رد شد');
        delete fails[failKey];
        await saveFails(env, fails);
      } else {
        continue; // do not advance cursor → retried next tick
      }
    }
    cursor = unit.msgs[unit.msgs.length - 1].id;
    await env.MIRROR.put(cursorKey, String(cursor));
  }

  if (hmapDirty) {
    // keep the mirror map bounded (newest ~100 sources per channel)
    let keys = Object.keys(hmap);
    if (keys.length > 140) {
      keys.sort((a, b) => Number(a) - Number(b));
      for (const k of keys.slice(0, keys.length - 100)) delete hmap[k];
    }
    await env.MIRROR.put(hkey, JSON.stringify(hmap));
  }
  return cursor;
}

/* ---------------- edit / delete sync ---------------- */

async function syncEdits(env, session, state, ch, subBudget, notes) {
  const hkey = 'hmap:' + ch.id;
  let hmap = {};
  try {
    hmap = JSON.parse((await env.MIRROR.get(hkey)) || '{}');
  } catch (e) {
    hmap = {};
  }
  const keys = Object.keys(hmap);
  if (!keys.length) return;
  if (subBudget.external < 8) return;
  keys.sort((a, b) => Number(b) - Number(a));
  const watch = keys.slice(0, 80);
  let r;
  try {
    r = ch.resolved && ch.resolved.kind === 'channel'
      ? await eitaaInvoke(encGetChannelMessages(ch.resolved, watch), { session, subBudget })
      : await eitaaInvoke(encGetMessages(watch), { session, subBudget });
  } catch (e) {
    notes.push('خطا در بررسی ویرایش‌های ' + ch.eitaa + ': ' + ((e && e.text) || (e && e.message)));
    return;
  }
  const fresh = new Map();
  for (const m of r.messages || []) {
    if (m && m.id != null) fresh.set(Number(m.id), m);
  }
  let dirty = false;
  for (const key of watch) {
    const entry = hmap[key];
    const m = fresh.get(Number(key));
    if (!entry || !m) continue;
    if (m._ === 'messageEmpty') {
      await deleteSource(env, state, ch, hmap, key, entry, subBudget, notes);
      dirty = true;
    } else if (m._ === 'message') {
      const ed = editDateOf(m);
      if (ed > Number(entry.e || 0)) {
        await applyEdit(env, session, state, ch, hmap, key, entry, m, subBudget, notes);
        dirty = true;
      }
    }
  }
  if (dirty) await env.MIRROR.put(hkey, JSON.stringify(hmap));
}

async function deleteBaleIds(state, ch, ids, subBudget, notes) {
  for (const id of ids || []) {
    if (!id) continue;
    try {
      await baleDeleteMessage(state.baleToken, ch.bale, id, subBudget);
    } catch (e) {
      // e.g. the 48h deletion window passed or the message is gone already
      notes.push('حذف پیام ' + id + ' در بله ممکن نشد: ' + ((e && e.description) || (e && e.message)));
    }
  }
}

async function deleteSource(env, state, ch, hmap, key, entry, subBudget, notes) {
  await deleteBaleIds(state, ch, entry.b, subBudget, notes);
  delete hmap[key];
}

async function applyEdit(env, session, state, ch, hmap, key, entry, m, subBudget, notes) {
  const newSig = mediaSigOf(m);
  const ids = (entry.b || []).filter(Boolean);
  const freshText = renderEntities(m.message || '', m.entities);
  const isCaptionEdit =
    (entry.k === 'media' || entry.k === 'album') &&
    entry.cb &&
    (entry.k === 'media' || key === String(entry.c));
  let done = false;
  entry.ef = (entry.ef || 0) + 1;
  try {
    if (ids.length && newSig === (entry.m || '')) {
      if (entry.k === 'text' && ids.length === 1 && m.message) {
        await baleEditMessageText(state.baleToken, ch.bale, ids[0], freshText, subBudget);
        done = true;
      } else if (isCaptionEdit && (freshText || !m.message)) {
        await baleEditMessageCaption(state.baleToken, ch.bale, entry.cb, freshText.slice(0, 4000), subBudget);
        done = true;
      }
    }
    if (!done) {
      // media swapped / multi-part / album member edit → replace this source's messages
      await deleteBaleIds(state, ch, ids, subBudget, notes);
      const rec = await processMessage(env, session, state, ch, m, subBudget, notes);
      entry.b = rec.ids;
      entry.m = newSig;
      entry.k = rec.kind;
      entry.cb = rec.ids[0] || 0;
      entry.c = m.id;
      done = true;
    }
    entry.e = editDateOf(m) || entry.e;
    delete entry.ef;
  } catch (e) {
    notes.push('خطا در همگام‌سازی ویرایش پیام ' + key + ': ' + ((e && e.description) || (e && e.message)));
    await pushLog(env, 'edit ' + ch.eitaa + '/' + key + ': ' + ((e && e.description) || (e && e.message)), true);
    if (entry.ef >= 3) {
      entry.e = editDateOf(m) || entry.e; // give up on this edit after 3 tries
      delete entry.ef;
    }
  }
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

  let lockHeld = false;
  const acquire = async () => {
    if (lockHeld) return true;
    lockHeld = await acquireTickLock(env);
    return lockHeld;
  };

  try {
    // 1) resume a staged big-file job if any
    const job = await loadJob(env);
    if (job) {
      if (!(await acquire())) return { skipped: 'locked' };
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
        await processChannel(env, session, state, ch, subBudget, notes, acquire);
      } catch (e) {
        const msg = String((e && e.message) || e);
        notes.push('خطا در کانال ' + ch.eitaa + ': ' + msg);
        await pushLog(env, 'channel ' + ch.eitaa + ': ' + msg, true);
        if (e instanceof EitaaRpcError && (e.code === 401 || /AUTH|LOGIN|SESSION/i.test(e.text))) {
          await notifyAdmin(env, state, '⛔ نشست ایتا نامعتبر شد (' + e.text + ') — لازم است دوباره از صفحه‌ی راه‌اندازی وارد شوید.');
        }
      }
      try {
        await syncEdits(env, session, state, ch, subBudget, notes);
      } catch (e) {
        notes.push('خطا در همگام‌سازی ویرایش/حذف ' + ch.eitaa + ': ' + (e && e.message));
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
  } finally {
    if (lockHeld) await releaseTickLock(env);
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
