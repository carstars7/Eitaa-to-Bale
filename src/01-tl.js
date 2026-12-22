/* ============================================================
 * 01-tl.js — Eitaa TL binary runtime (layer 135)
 * Generic metadata-driven reader/decoder for the generated table
 * (TL_DATA / TL_IDS come from worker/schema.gen.js).
 * ============================================================ */
'use strict';

const TL_VECTOR_ID = 0x1cb5c415;
const TL_GZIP_ID = 0x3072cfa1;
const TL_BOOL_TRUE = 0x997275b5;
const TL_BOOL_FALSE = 0xbc799737;

/* ---------- Writer (only what the request encoders need) ---------- */
class TlWriter {
  constructor(cap = 512) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }
  _need(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2 || 256;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  raw(bytes) {
    this._need(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  u32(v) {
    this._need(4);
    new DataView(this.buf.buffer).setUint32(this.len, v >>> 0, true);
    this.len += 4;
  }
  i32(v) {
    this._need(4);
    new DataView(this.buf.buffer).setInt32(this.len, v | 0, true);
    this.len += 4;
  }
  i64(v) {
    let x = BigInt.asUintN(64, BigInt(v));
    this._need(8);
    const dv = new DataView(this.buf.buffer);
    dv.setUint32(this.len, Number(x & 0xffffffffn), true);
    dv.setUint32(this.len + 4, Number((x >> 32n) & 0xffffffffn), true);
    this.len += 8;
  }
  f64(v) {
    this._need(8);
    new DataView(this.buf.buffer).setFloat64(this.len, v, true);
    this.len += 8;
  }
  tlBytes(data) {
    if (typeof data === 'string') data = new TextEncoder().encode(data);
    const n = data.length;
    if (n < 254) {
      this._need(1 + n);
      this.buf[this.len++] = n;
      this.raw(data);
      const pad = (n + 1) % 4;
      if (pad) this.raw(new Uint8Array(4 - pad));
    } else {
      this._need(4 + n);
      this.buf[this.len++] = 254;
      this.buf[this.len++] = n & 0xff;
      this.buf[this.len++] = (n >> 8) & 0xff;
      this.buf[this.len++] = (n >> 16) & 0xff;
      this.raw(data);
      const pad = n % 4;
      if (pad) this.raw(new Uint8Array(4 - pad));
    }
  }
  tlStr(s) {
    this.tlBytes(s == null ? '' : String(s));
  }
  out() {
    return this.buf.slice(0, this.len);
  }
}

/* ---------- Reader ---------- */
class TlReader {
  constructor(bytes) {
    this.b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.p = 0;
  }
  _take(n) {
    if (this.p + n > this.b.length) throw new Error('TL: unexpected end of data');
    return n;
  }
  uint() {
    this._take(4);
    const v = (this.b[this.p] | (this.b[this.p + 1] << 8) | (this.b[this.p + 2] << 16) | (this.b[this.p + 3] << 24)) >>> 0;
    this.p += 4;
    return v;
  }
  int() {
    return this.uint() | 0;
  }
  long() {
    this._take(8);
    const lo = (this.b[this.p] | (this.b[this.p + 1] << 8) | (this.b[this.p + 2] << 16) | (this.b[this.p + 3] << 24)) >>> 0;
    const hi = (this.b[this.p + 4] | (this.b[this.p + 5] << 8) | (this.b[this.p + 6] << 16) | (this.b[this.p + 7] << 24)) >>> 0;
    this.p += 8;
    return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo));
  }
  double() {
    this._take(8);
    const v = new DataView(this.b.buffer, this.b.byteOffset + this.p, 8).getFloat64(0, true);
    this.p += 8;
    return v;
  }
  rawBytes(n) {
    this._take(n);
    const out = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return out;
  }
  tlBytes() {
    this._take(1);
    const first = this.b[this.p];
    let length, pad;
    if (first === 254) {
      this._take(4);
      length = this.b[this.p + 1] | (this.b[this.p + 2] << 8) | (this.b[this.p + 3] << 16);
      this.p += 4;
      pad = length % 4;
    } else {
      length = first;
      this.p += 1;
      pad = (length + 1) % 4;
    }
    const data = this.rawBytes(length);
    if (pad) this._take(4 - pad), (this.p += 4 - pad);
    return data;
  }
  tlStr() {
    return new TextDecoder('utf-8', { fatal: false }).decode(this.tlBytes());
  }
}

/* ---------- Schema index (lazy) ---------- */
let _tlIndex = null;
function tlIndex() {
  if (_tlIndex) return _tlIndex;
  const map = new Map();
  for (const line of TL_DATA.split('\n')) {
    const i1 = line.indexOf('|');
    const i2 = line.indexOf('|', i1 + 1);
    map.set(Number(line.slice(0, i1)) >>> 0, {
      pred: line.slice(i1 + 1, i2),
      spec: line.slice(i2 + 1),
      fields: null,
    });
  }
  _tlIndex = map;
  return map;
}

/* Field spec: "#name" | "name:TYPE" | "name:flags.N?TYPE" */
function tlParseFields(spec) {
  if (spec === '') return [];
  return spec.split(',').map((f) => {
    if (f[0] === '#') return { kind: 'flags', name: f.slice(1) };
    const ci = f.indexOf(':');
    const name = f.slice(0, ci);
    let rest = f.slice(ci + 1);
    const qi = rest.indexOf('?');
    if (qi !== -1 && /^((?:flags\d*|eFlags)\.\d+)$/.test(rest.slice(0, qi))) {
      const cond = rest.slice(0, qi);
      return { kind: 'cond', name, cond, bit: Number(cond.split('.')[1]), flagName: cond.split('.')[0], type: tlParseType(rest.slice(qi + 1)) };
    }
    return { kind: 'plain', name, type: tlParseType(rest) };
  });
}

function tlParseType(tok) {
  if (tok.length === 1) {
    switch (tok) {
      case 'i': return { t: 'i' };
      case 'l': return { t: 'l' };
      case 'd': return { t: 'd' };
      case 's': return { t: 's' };
      case 'b': return { t: 'b' };
      case '1': return { t: '1' };
      case '2': return { t: '2' };
      case 'B': return { t: 'B' };
      case 't': return { t: 't' };
      case 'X': return { t: 'X' };
    }
  }
  if (tok[0] === 'V' || tok[0] === 'v') {
    return { t: 'vec', boxed: tok[0] === 'V', inner: tlParseType(tok.slice(2, -1)) };
  }
  return { t: 'obj', name: tok };
}

function tlReadType(r, type) {
  switch (type.t) {
    case 'i': return r.int();
    case 'l': return r.long();
    case 'd': return r.double();
    case 's': return r.tlStr();
    case 'b': return r.tlBytes();
    case '1': return r.rawBytes(16);
    case '2': return r.rawBytes(32);
    case 'B': return r.uint() === TL_BOOL_TRUE;
    case 't': return true;
    case 'X': return tlReadObject(r);
    case 'vec': {
      if (type.boxed) {
        const cid = r.uint();
        if (cid === TL_GZIP_ID) {
          throw new Error('TL: gzip inside vector not supported');
        }
        if (cid !== TL_VECTOR_ID) throw new Error('TL: bad vector id ' + cid);
      }
      const count = r.int();
      if (count < 0 || count > 1e6) throw new Error('TL: bad vector count ' + count);
      const out = new Array(count);
      for (let i = 0; i < count; i++) out[i] = tlReadType(r, type.inner);
      return out;
    }
    case 'obj': return tlReadObject(r);
    default: throw new Error('TL: bad type token');
  }
}

function tlReadObject(r) {
  const cid = r.uint();
  if (cid === TL_GZIP_ID) {
    throw new Error('TL: unexpected nested gzip_packed (inflate the response first)');
  }
  if (cid === TL_BOOL_TRUE) return true;
  if (cid === TL_BOOL_FALSE) return false;
  const entry = tlIndex().get(cid);
  if (!entry) throw new Error('TL: unknown constructor ' + (cid >>> 0).toString(16));
  if (!entry.fields) entry.fields = tlParseFields(entry.spec);
  const obj = { _: entry.pred };
  for (const f of entry.fields) {
    if (f.kind === 'flags') {
      obj[f.name] = r.int() | 0;
    } else if (f.kind === 'cond') {
      const fv = obj[f.flagName];
      if ((fv >>> f.bit) & 1) {
        obj[f.name] = f.type.t === 't' ? true : tlReadType(r, f.type);
      } else {
        obj[f.name] = f.type.t === 't' ? false : null;
      }
    } else {
      obj[f.name] = tlReadType(r, f.type);
    }
  }
  return obj;
}

/** Decode one TL object from a full response buffer, inflating gzip_packed if needed. */
async function tlDecodeResponse(bytes) {
  let buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length >= 4) {
    const cid = (buf[0] | (buf[1] << 8) | (buf[2] << 16) | (buf[3] << 24)) >>> 0;
    if (cid === TL_GZIP_ID) {
      buf = await tlGunzip(buf);
    }
  }
  return tlReadObject(new TlReader(buf));
}

async function tlGunzip(buf) {
  const r = new TlReader(buf);
  r.uint(); // gzip id
  const packed = r.tlBytes();
  for (const fmt of ['gzip', 'deflate']) {
    try {
      const ds = new DecompressionStream(fmt);
      const stream = new Blob([packed]).stream().pipeThrough(ds);
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) {
      /* try next format */
    }
  }
  throw new Error('TL: cannot inflate gzip_packed');
}
