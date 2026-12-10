import { ProtocolError } from './protocol.js';

// Incremental TLV record reassembler. A logical record (and therefore a CJK
// name field inside a TRACK_HEADER / RENAME body) may span any number of
// upstream packets or arbitrary byte cuts; partial records are carried until
// the full length is available.
export class RecordStreamParser {
  constructor() {
    this.carry = Buffer.alloc(0);
    this.bytesIn = 0;
    this.recordsOut = 0;
  }

  feed(chunk) {
    if (chunk == null || chunk.length === 0) return [];
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.bytesIn += incoming.length;
    this.carry = this.carry.length ? Buffer.concat([this.carry, incoming]) : Buffer.from(incoming);

    const records = [];
    let off = 0;
    while (this.carry.length - off >= 5) {
      const tag = this.carry[off];
      const bodyLength = this.carry.readUInt32BE(off + 1);
      if (bodyLength > 64 * 1024 * 1024) {
        throw new ProtocolError(`implausible record body length ${bodyLength} for tag 0x${tag.toString(16)}`);
      }
      const recordLength = 5 + bodyLength;
      if (this.carry.length - off < recordLength) break;
      const body = Buffer.from(this.carry.subarray(off + 5, off + recordLength));
      records.push({ tag, body, offset: this.bytesIn - this.carry.length + off, recordLength });
      off += recordLength;
      this.recordsOut++;
    }
    if (off > 0) {
      this.carry = Buffer.from(this.carry.subarray(off));
    }
    return records;
  }

  get pendingBytes() {
    return this.carry.length;
  }

  flush() {
    if (this.carry.length !== 0) {
      throw new ProtocolError(
        `stream ended with ${this.carry.length} byte(s) of an incomplete record`,
      );
    }
  }
}
