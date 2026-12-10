import { ByteReader, ByteWriter, crc32 } from './binary.js';

export const MAGIC = 0x454e; // 'EN'
export const PROTOCOL_VERSION = 1;

export const TAG = Object.freeze({
  SCORE_BEGIN: 0x01,
  TRACK_HEADER: 0x02,
  RENAME: 0x03,
  SEGMENT: 0x04,
  SCORE_END: 0x05,
});

export const PACKET_FLAG = Object.freeze({
  BACKUP: 0x01,
});

export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export class PacketCrcError extends ProtocolError {
  constructor(message) {
    super(message);
    this.name = 'PacketCrcError';
  }
}

// ---------- logical TLV records ----------
// record = tag:u8 | bodyLength:u32BE | body:bodyLength

export function encodeRecord(tag, body) {
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const out = Buffer.allocUnsafe(5 + bodyBuf.length);
  out[0] = tag;
  out.writeUInt32BE(bodyBuf.length, 1);
  bodyBuf.copy(out, 5);
  return out;
}

export function encodeScoreBegin({ scoreId, totalBeats, ppq = 480 }) {
  const w = new ByteWriter(32);
  w.str8(scoreId).u32(totalBeats >>> 0).u16(ppq);
  return encodeRecord(TAG.SCORE_BEGIN, w.toBuffer());
}

export function decodeScoreBegin(body) {
  const r = new ByteReader(body);
  const scoreId = r.str8();
  const totalBeats = r.u32();
  const ppq = r.u16();
  return { scoreId, totalBeats, ppq };
}

// flags bit0: empty part (空声部, no segments)
export const TRACK_FLAG_EMPTY = 0x01;

export function encodeTrackHeader(t) {
  const w = new ByteWriter(96);
  w.u16(t.trackNo);
  w.str8(t.group);
  w.u32(t.startBeat >>> 0);
  w.u32(t.endBeat >>> 0);
  w.str16(t.name);
  w.u8(t.empty ? TRACK_FLAG_EMPTY : 0);
  return encodeRecord(TAG.TRACK_HEADER, w.toBuffer());
}

export function decodeTrackHeader(body) {
  const r = new ByteReader(body);
  const trackNo = r.u16();
  const group = r.str8();
  const startBeat = r.u32();
  const endBeat = r.u32();
  const name = r.str16();
  const flags = r.u8();
  return {
    trackNo,
    group,
    startBeat,
    endBeat,
    name,
    empty: (flags & TRACK_FLAG_EMPTY) !== 0,
    flags,
  };
}

export function encodeRename(cmd) {
  const w = new ByteWriter(80);
  w.u32(cmd.renameId >>> 0);
  w.u32(cmd.beat >>> 0);
  w.u16(cmd.trackNo);
  w.str16(cmd.name);
  w.str8(cmd.swapId ?? '');
  w.u8(cmd.side ?? 0);
  return encodeRecord(TAG.RENAME, w.toBuffer());
}

export function decodeRename(body) {
  const r = new ByteReader(body);
  const renameId = r.u32();
  const beat = r.u32();
  const trackNo = r.u16();
  const name = r.str16();
  const swapId = r.str8();
  const side = r.u8();
  return { renameId, beat, trackNo, name, swapId: swapId || null, side };
}

// SEGMENT body:
// id:u32 trackNo:u16 startBeat:u32 endBeat:u32 flags:u8 kind:u8 pitch:u16
// audioLen:u32 audio:bytes
export const SEGMENT_FLAG_CONFIRMED = 0x01;

export const SEGMENT_KIND = Object.freeze({
  TONE: 0,
  ACCOMPANIMENT: 1,
});

export function encodeSegment(s) {
  const audio = Buffer.isBuffer(s.audio) ? s.audio : Buffer.from(s.audio ?? []);
  const w = new ByteWriter(24 + audio.length);
  w.u32(s.id >>> 0);
  w.u16(s.trackNo);
  w.u32(s.startBeat >>> 0);
  w.u32(s.endBeat >>> 0);
  w.u8(s.confirmed ? SEGMENT_FLAG_CONFIRMED : 0);
  w.u8(s.kind ?? SEGMENT_KIND.TONE);
  w.u16(s.pitch ?? 0);
  w.u32(audio.length).bytes(audio);
  return encodeRecord(TAG.SEGMENT, w.toBuffer());
}

export function decodeSegment(body) {
  const r = new ByteReader(body);
  const id = r.u32();
  const trackNo = r.u16();
  const startBeat = r.u32();
  const endBeat = r.u32();
  const flags = r.u8();
  const kind = r.u8();
  const pitch = r.u16();
  const audioLen = r.u32();
  const audio = Buffer.from(r.bytes(audioLen));
  return {
    id,
    trackNo,
    startBeat,
    endBeat,
    confirmed: (flags & SEGMENT_FLAG_CONFIRMED) !== 0,
    kind,
    pitch,
    audio,
  };
}

export function encodeScoreEnd({ recordCount = 0 } = {}) {
  const w = new ByteWriter(8);
  w.u32(recordCount >>> 0);
  return encodeRecord(TAG.SCORE_END, w.toBuffer());
}

export function decodeScoreEnd(body) {
  return { recordCount: new ByteReader(body).u32() };
}

export function decodeRecord(tag, body) {
  switch (tag) {
    case TAG.SCORE_BEGIN:
      return { kind: 'score-begin', data: decodeScoreBegin(body) };
    case TAG.TRACK_HEADER:
      return { kind: 'track-header', data: decodeTrackHeader(body) };
    case TAG.RENAME:
      return { kind: 'rename', data: decodeRename(body) };
    case TAG.SEGMENT:
      return { kind: 'segment', data: decodeSegment(body) };
    case TAG.SCORE_END:
      return { kind: 'score-end', data: decodeScoreEnd(body) };
    default:
      throw new ProtocolError(`unknown record tag 0x${tag.toString(16)}`);
  }
}

// ---------- transport packets ----------
// header (20 bytes): magic u16 | version u8 | flags u8 | streamId u32 |
//                     seq u32 | shardId u32 | payloadLen u32
// trailer: crc32 u32 over header+payload
export const PACKET_HEADER_SIZE = 20;
export const PACKET_CRC_SIZE = 4;
export const PACKET_OVERHEAD = PACKET_HEADER_SIZE + PACKET_CRC_SIZE;

export function encodePacket(p) {
  const payload = Buffer.isBuffer(p.payload) ? p.payload : Buffer.from(p.payload ?? []);
  const out = Buffer.allocUnsafe(PACKET_OVERHEAD + payload.length);
  out.writeUInt16BE(MAGIC, 0);
  out[2] = PROTOCOL_VERSION;
  out[3] = p.flags ?? 0;
  out.writeUInt32BE(p.streamId >>> 0, 4);
  out.writeUInt32BE(p.seq >>> 0, 8);
  out.writeUInt32BE(p.shardId >>> 0, 12);
  out.writeUInt32BE(payload.length, 16);
  payload.copy(out, PACKET_HEADER_SIZE);
  const crc = crc32(out.subarray(0, PACKET_HEADER_SIZE + payload.length));
  out.writeUInt32BE(crc, PACKET_HEADER_SIZE + payload.length);
  return out;
}

export function decodePacket(buf, offset = 0, { verifyCrc = true } = {}) {
  if (buf.length - offset < PACKET_OVERHEAD) {
    throw new ProtocolError(`packet too short at offset ${offset}: ${buf.length - offset} bytes`);
  }
  if (buf.readUInt16BE(offset) !== MAGIC) {
    throw new ProtocolError(`bad packet magic at offset ${offset}`);
  }
  const version = buf[offset + 2];
  if (version !== PROTOCOL_VERSION) {
    throw new ProtocolError(`unsupported packet version ${version}`);
  }
  const flags = buf[offset + 3];
  const streamId = buf.readUInt32BE(offset + 4);
  const seq = buf.readUInt32BE(offset + 8);
  const shardId = buf.readUInt32BE(offset + 12);
  const payloadLen = buf.readUInt32BE(offset + 16);
  const packetLen = PACKET_OVERHEAD + payloadLen;
  if (buf.length - offset < packetLen) {
    throw new ProtocolError(`truncated packet at offset ${offset}: need ${packetLen}, have ${buf.length - offset}`);
  }
  const payloadStart = offset + PACKET_HEADER_SIZE;
  const payload = Buffer.from(buf.subarray(payloadStart, payloadStart + payloadLen));
  const crcOffset = payloadStart + payloadLen;
  const expectedCrc = buf.readUInt32BE(crcOffset);
  if (verifyCrc) {
    const actualCrc = crc32(buf.subarray(offset, crcOffset));
    if (actualCrc !== expectedCrc) {
      throw new PacketCrcError(
        `CRC mismatch for stream ${streamId} shard ${shardId} seq ${seq}: expected ${expectedCrc}, got ${actualCrc}`,
      );
    }
  }
  return {
    packet: { flags, streamId, seq, shardId, payload, payloadCrc: crc32(payload) },
    packetLen,
  };
}

// Streaming framer for a wire byte stream of concatenated packets.
export class PacketFramer {
  constructor() {
    this.carry = Buffer.alloc(0);
    this.packets = [];
  }

  feed(chunk) {
    if (!chunk || chunk.length === 0) return [];
    this.carry = this.carry.length ? Buffer.concat([this.carry, chunk]) : Buffer.from(chunk);
    const out = [];
    let off = 0;
    for (;;) {
      if (this.carry.length - off < PACKET_HEADER_SIZE) break;
      if (this.carry.readUInt16BE(off) !== MAGIC) {
        throw new ProtocolError(`bad packet magic in wire at offset ${off}`);
      }
      const payloadLen = this.carry.readUInt32BE(off + 16);
      const packetLen = PACKET_OVERHEAD + payloadLen;
      if (this.carry.length - off < packetLen) break;
      const { packet } = decodePacket(this.carry, off);
      out.push(packet);
      off += packetLen;
    }
    if (off > 0) this.carry = Buffer.from(this.carry.subarray(off));
    return out;
  }

  flush() {
    if (this.carry.length !== 0) {
      throw new ProtocolError(`wire ended with ${this.carry.length} unframed byte(s)`);
    }
  }
}
