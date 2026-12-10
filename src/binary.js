import { createHash } from 'node:crypto';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer, initial = 0xffffffff) {
  let crc = initial >>> 0;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export class ByteWriter {
  constructor(initialCapacity = 64) {
    this.chunks = [];
    this.length = 0;
    this._buf = Buffer.allocUnsafe(initialCapacity);
    this._pos = 0;
  }

  _ensure(n) {
    if (this._pos + n <= this._buf.length) return;
    const grown = Buffer.allocUnsafe(Math.max(this._buf.length * 2, this._pos + n + 64));
    this._buf.copy(grown, 0, 0, this._pos);
    this._buf = grown;
  }

  u8(v) {
    this._ensure(1);
    this._buf[this._pos++] = v & 0xff;
    this.length++;
    return this;
  }

  u16(v) {
    this._ensure(2);
    this._buf.writeUInt16BE(v >>> 0, this._pos);
    this._pos += 2;
    this.length += 2;
    return this;
  }

  u32(v) {
    this._ensure(4);
    this._buf.writeUInt32BE(v >>> 0, this._pos);
    this._pos += 4;
    this.length += 4;
    return this;
  }

  bytes(b) {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
    this._ensure(buf.length);
    buf.copy(this._buf, this._pos);
    this._pos += buf.length;
    this.length += buf.length;
    return this;
  }

  // u8-prefixed UTF-8 string (for short ids / group names)
  str8(s) {
    const b = Buffer.from(String(s), 'utf8');
    if (b.length > 0xff) throw new Error(`str8 too long: ${b.length}`);
    return this.u8(b.length).bytes(b);
  }

  // u16-prefixed UTF-8 string (for CJK part names)
  str16(s) {
    const b = Buffer.from(String(s), 'utf8');
    if (b.length > 0xffff) throw new Error(`str16 too long: ${b.length}`);
    return this.u16(b.length).bytes(b);
  }

  // Byte offset (relative to the body start) where the next str16 value bytes begin.
  mark() {
    return this.length;
  }

  toBuffer() {
    return Buffer.from(this._buf.subarray(0, this._pos));
  }
}

export class ByteReader {
  constructor(buffer, offset = 0, end = buffer.length) {
    this.buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    this.pos = offset;
    this.end = end;
  }

  get remaining() {
    return this.end - this.pos;
  }

  _need(n) {
    if (this.pos + n > this.end) {
      throw new RangeError(`truncated field: need ${n} bytes at offset ${this.pos}, have ${this.remaining}`);
    }
  }

  u8() {
    this._need(1);
    return this.buf[this.pos++];
  }

  u16() {
    this._need(2);
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }

  u32() {
    this._need(4);
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  bytes(n) {
    this._need(n);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  str8() {
    const n = this.u8();
    return this.bytes(n).toString('utf8');
  }

  str16() {
    const n = this.u16();
    return this.bytes(n).toString('utf8');
  }

  atEnd() {
    return this.pos >= this.end;
  }
}
