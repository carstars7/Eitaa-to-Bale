/* ============================================================
 * 03-bale.js — Bale Bot API client (https://tapi.bale.ai/bot<token>/METHOD)
 * Docs: https://docs.bale.ai/ — Bot API based on Telegram's, file upload
 * via multipart/form-data, captions 0..4096, file limits: 10 MB photos /
 * 50 MB everything else (upload via multipart).
 * ============================================================ */
'use strict';

const BALE_API = 'https://tapi.bale.ai/bot';
const BALE_MAX_PHOTO = 10 * 1024 * 1024;
const BALE_MAX_FILE = 50 * 1024 * 1024;
const BALE_TEXT_LIMIT = 4096;

class BaleError extends Error {
  constructor(errorCode, description, payload) {
    super('Bale error ' + errorCode + ': ' + description);
    this.errorCode = errorCode;
    this.description = description || '';
    this.payload = payload;
    this.name = 'BaleError';
    this.isParseError =
      errorCode === 400 && /parse|markdown|entit/i.test(this.description);
  }
}

function baleSleep(ms) {
  return new Promise((res) => setTimeout(res, ms));
}

async function baleCall(token, method, params, subBudget, isForm) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (subBudget) {
      if (subBudget.external <= 0) throw new Error('subrequest budget exhausted');
      subBudget.external--;
    }
    let res;
    if (isForm) {
      res = await fetch(BALE_API + token + '/' + method, { method: 'POST', body: params });
    } else {
      res = await fetch(BALE_API + token + '/' + method, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
    }
    let data;
    try {
      data = await res.json();
    } catch (e) {
      data = { ok: false, error_code: res.status, description: 'invalid JSON response' };
    }
    if (data.ok) return data.result;
    const err = new BaleError(data.error_code, data.description, data);
    if (data.error_code === 429 && attempt < 2) {
      const wait = (data.parameters && data.parameters.retry_after) || 2;
      await baleSleep(Math.min(wait, 30) * 1000);
      continue;
    }
    if (data.error_code >= 500 && attempt < 2) {
      await baleSleep(1500);
      continue;
    }
    throw err;
  }
  throw new BaleError(0, 'unreachable', null);
}

/** Send a text message (Markdown attempted first, plain fallback). */
async function baleSendText(token, chatId, text, subBudget, extra) {
  const chunks = splitText(text, BALE_TEXT_LIMIT - 8);
  let first = null;
  for (const chunk of chunks) {
    try {
      const r = await baleCall(token, 'sendMessage', { chat_id: chatId, text: chunk, ...(extra || {}) }, subBudget);
      if (!first) first = r;
    } catch (e) {
      if (e instanceof BaleError && e.isParseError) {
        const r = await baleCall(token, 'sendMessage', { chat_id: chatId, text: sanitizePlain(chunk), ...(extra || {}) }, subBudget);
        if (!first) first = r;
      } else {
        throw e;
      }
    }
  }
  return first;
}

/* ---------------- multipart streaming upload ---------------- */

/**
 * Build a multipart/form-data body with a streamed file part.
 * Returns {stream, length, boundary, write(chunk), end(), abort(err)}.
 * fields: {name: stringValue}.  file: {field, filename, mime, size}.
 */
function baleMultipartBody(fields, file) {
  const enc = new TextEncoder();
  const boundary = '----Eitaa2Bale' + Math.random().toString(16).slice(2) + Date.now().toString(16);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value == null || value === '') continue;
    parts.push(enc.encode('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n'));
  }
  const asciiName = String(file.filename || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_');
  const encodedName = encodeURIComponent(String(file.filename || 'file'));
  const head = enc.encode(
    '--' + boundary + '\r\nContent-Disposition: form-data; name="' + file.field + '"; filename="' + asciiName + '"; filename*=UTF-8\'\'' + encodedName +
    '\r\nContent-Type: ' + (file.mime || 'application/octet-stream') + '\r\n\r\n'
  );
  const tail = enc.encode('\r\n--' + boundary + '--\r\n');
  let length = head.length + tail.length;
  for (const p of parts) length += p.length;
  length += file.size;

  let ctl = null;
  const stream = new ReadableStream({
    start(c) {
      ctl = c;
      for (const p of parts) c.enqueue(p);
      c.enqueue(head);
    },
  });
  return {
    stream,
    length,
    boundary,
    write(chunk) {
      ctl.enqueue(chunk);
    },
    end() {
      ctl.enqueue(tail);
      ctl.close();
    },
    abort(err) {
      try {
        ctl.error(err);
      } catch (e) {
        /* already closed */
      }
    },
  };
}

/**
 * Start an upload; caller feeds file bytes with write()/end().
 * fields: {chat_id, caption, ...}. file: {field, filename, mime, size}.
 * Returns {promise, write, end, abort}.
 */
function baleStartUpload(token, method, fields, file, subBudget) {
  const body = baleMultipartBody(fields, file);
  const headers = { 'Content-Type': 'multipart/form-data; boundary=' + body.boundary };
  // Content-Length is set when possible; if the runtime forbids it for stream
  // bodies we fall back to chunked transfer-encoding.
  let promise;
  try {
    promise = fetch(BALE_API + token + '/' + method, {
      method: 'POST',
      headers: { ...headers, 'Content-Length': String(body.length) },
      body: body.stream,
    });
  } catch (e) {
    promise = fetch(BALE_API + token + '/' + method, { method: 'POST', headers, body: body.stream });
  }
  if (subBudget) {
    if (subBudget.external <= 0) {
      body.abort(new Error('subrequest budget exhausted'));
    } else {
      subBudget.external--;
    }
  }
  const wrapped = promise.then(async (res) => {
    let data;
    try {
      data = await res.json();
    } catch (e) {
      data = { ok: false, error_code: res.status, description: 'invalid JSON response' };
    }
    if (data.ok) return data.result;
    throw new BaleError(data.error_code, data.description, data);
  });
  wrapped.catch(() => {}); // avoid unhandled rejection when the caller aborts first
  return {
    promise: wrapped,
    write: (c) => body.write(c),
    end: () => body.end(),
    abort: (e) => body.abort(e),
  };
}

/** Buffered multipart upload for small/cached media (FormData + Blob). */
async function baleSendBuffered(token, method, fields, file, bytes, subBudget) {
  const fd = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (value == null || value === '') continue;
    fd.append(name, String(value));
  }
  fd.append(file.field, new Blob([bytes], { type: file.mime || 'application/octet-stream' }), file.filename || 'file');
  return baleCall(token, method, fd, subBudget, true);
}

/* ---------------- text rendering ---------------- */

function splitText(text, limit) {
  if (text.length <= limit) return [text];
  const out = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

function sanitizePlain(text) {
  return String(text).replace(/[*_`\[\]]/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

const ENTITY_WRAP = {
  messageEntityBold: (e, seg) => ['*', '*'],
  messageEntityItalic: (e, seg) => ['_', '_'],
  messageEntityCode: (e, seg) => ['`', '`'],
  messageEntityPre: (e, seg) => ['```\n', '\n```'],
  messageEntityTextUrl: (e, seg) => ['[', '](' + (e.url || '') + ')'],
  messageEntityUrl: (e, seg) => ['[', '](' + seg + ')'],
  messageEntityEmail: (e, seg) => ['[', '](mailto:' + seg + ')'],
};

/**
 * Convert a Telegram/Eitaa text + TL entities to Bale Markdown.
 * Returns the original text when entities are absent/invalid.
 */
function renderEntities(text, entities) {
  if (!text) return '';
  const usable = (entities || [])
    .filter((e) => ENTITY_WRAP[e._] && e.offset >= 0 && e.length > 0 && e.offset + e.length <= text.length)
    .map((e) => ({ e, start: e.offset, end: e.offset + e.length }));
  if (!usable.length) return text;

  usable.sort((a, b) => a.start - b.start || b.end - a.end);
  // verify proper nesting
  const stack = [];
  for (const u of usable) {
    while (stack.length && stack[stack.length - 1].end <= u.start) stack.pop();
    if (stack.length && stack[stack.length - 1].end < u.end) return text; // partial overlap
    stack.push(u);
  }

  // boundary events
  const events = new Map(); // pos -> {opens:[], closes:[]}
  const ev = (pos) => {
    if (!events.has(pos)) events.set(pos, { opens: [], closes: [] });
    return events.get(pos);
  };
  for (const u of usable) {
    ev(u.start).opens.push(u);
    ev(u.end).closes.push(u);
  }
  const positions = [...events.keys()].sort((a, b) => a - b);
  let out = '';
  let prev = 0;
  for (const pos of positions) {
    out += text.slice(prev, pos);
    const { opens, closes } = events.get(pos);
    closes.sort((a, b) => a.end - b.end); // inner first
    for (const u of closes) {
      const seg = text.slice(u.start, u.end);
      out += ENTITY_WRAP[u.e._](u.e, seg)[1];
    }
    opens.sort((a, b) => b.end - a.end); // outer first
    for (const u of opens) {
      const seg = text.slice(u.start, u.end);
      out += ENTITY_WRAP[u.e._](u.e, seg)[0];
    }
    prev = pos;
  }
  out += text.slice(prev);
  return out;
}
