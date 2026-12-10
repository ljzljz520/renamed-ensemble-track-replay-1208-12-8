import { ProtocolError } from './protocol.js';

export class ShardConflictError extends ProtocolError {
  constructor(message) {
    super(message);
    this.name = 'ShardConflictError';
  }
}

// Dedup registry for transport shards. A late backup shard reuses the same
// (streamId, shardId) identity and payload fingerprint as the original; it is
// counted as a duplicate and never reaches record/track creation.
export class ShardRegistry {
  constructor() {
    this.seen = new Map(); // key -> { streamId, shardId, seq, payloadCrc, payloadLen, flags, firstAt }
    this.newCount = 0;
    this.duplicateCount = 0;
  }

  static key(streamId, shardId) {
    return `${streamId}:${shardId}`;
  }

  consider(packet) {
    const key = ShardRegistry.key(packet.streamId, packet.shardId);
    const existing = this.seen.get(key);
    if (!existing) {
      this.seen.set(key, {
        streamId: packet.streamId,
        shardId: packet.shardId,
        seq: packet.seq,
        payloadCrc: packet.payloadCrc,
        payloadLen: packet.payload.length,
        flags: packet.flags,
      });
      this.newCount++;
      return 'new';
    }
    if (existing.payloadCrc !== packet.payloadCrc || existing.payloadLen !== packet.payload.length) {
      throw new ShardConflictError(
        `shard ${key} resent with different payload (crc ${existing.payloadCrc} vs ${packet.payloadCrc})`,
      );
    }
    this.duplicateCount++;
    return 'duplicate';
  }

  has(streamId, shardId) {
    return this.seen.has(ShardRegistry.key(streamId, shardId));
  }

  size() {
    return this.seen.size;
  }
}
