// Incremental UTF-8 decoder that keeps an incomplete multibyte sequence across
// calls. Node's TextDecoder supports this via the per-decode `stream` option.
export class Utf8StreamDecoder {
  constructor() {
    this.decoder = new TextDecoder('utf-8');
    this.chunks = [];
  }

  push(chunk) {
    this.chunks.push(this.decoder.decode(chunk, { stream: true }));
    return this;
  }

  finish() {
    this.chunks.push(this.decoder.decode());
    const out = this.chunks.join('');
    this.chunks = [];
    return out;
  }

  decodeAll(chunks) {
    for (const c of chunks) this.push(c);
    return this.finish();
  }
}

// Split a UTF-8 string into byte fragments at every boundary that cuts through
// a multibyte character, plus ordinary boundaries. Used by fixture builders and
// tests to force CJK header names across packets.
export function byteSplitPoints(text) {
  const bytes = Buffer.from(text, 'utf8');
  const points = [];
  for (let i = 1; i < bytes.length; i++) {
    const b = bytes[i];
    const isContinuation = (b & 0xc0) === 0x80;
    const prev = bytes[i - 1];
    const startsMultibyte = (prev & 0xe0) === 0xc0 || (prev & 0xf0) === 0xe0 || (prev & 0xf8) === 0xf0;
    if (isContinuation && startsMultibyte) points.push(i);
  }
  return points;
}
