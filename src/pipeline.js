import { PacketFramer, decodePacket } from './protocol.js';
import { RecordStreamParser } from './record-parser.js';
import { ShardRegistry } from './shard-registry.js';
import { EnsembleTrackWindow } from './window.js';

// Full receive pipeline:
//   wire bytes -> packet framing + CRC -> shard dedup ->
//   concatenated payloads -> TLV record reassembly -> ensemble track window
//
// Every stage is incremental, so arbitrary chunk/breakpoint delivery produces
// the same semantic result as one whole-buffer decode.
export class IngestionPipeline {
  constructor(options = {}) {
    this.window = new EnsembleTrackWindow(options.window ?? {});
    this.framer = new PacketFramer();
    this.parser = new RecordStreamParser();
    this.shards = new ShardRegistry();
    this.stats = {
      wireBytes: 0,
      packets: 0,
      acceptedShards: 0,
      duplicateShards: 0,
      payloadBytes: 0,
      records: 0,
    };
  }

  // Feed one already-decoded packet (e.g. loaded from packets.json).
  feedPacket(packet) {
    this.stats.packets++;
    this.stats.payloadBytes += packet.payload.length;
    const decision = this.shards.consider(packet);
    if (decision === 'duplicate') {
      this.stats.duplicateShards++;
      return { accepted: false, reason: 'duplicate-shard', decision };
    }
    this.stats.acceptedShards++;
    return this._ingestPayload(packet.payload);
  }

  // Feed a raw encoded packet Buffer.
  feedEncodedPacket(buf) {
    const { packet } = decodePacket(buf);
    return this.feedPacket(packet);
  }

  // Feed a TCP-like wire byte stream of concatenated encoded packets, with
  // arbitrary chunk boundaries (partial packet headers/payloads handled).
  feedWire(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.stats.wireBytes += incoming.length;
    const packets = this.framer.feed(incoming);
    const results = [];
    for (const p of packets) results.push(this.feedPacket(p));
    return results;
  }

  // Feed raw logical TLV bytes directly (the .ens breakpoint replay path).
  feedLogicalBytes(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const records = this.parser.feed(incoming);
    const handled = [];
    for (const r of records) handled.push(this.window.handleRecord(r));
    this.stats.records += records.length;
    return handled;
  }

  _ingestPayload(payload) {
    const records = this.parser.feed(payload);
    const handled = [];
    for (const r of records) handled.push(this.window.handleRecord(r));
    this.stats.records += records.length;
    return { accepted: true, decision: 'new', records: handled };
  }

  finish() {
    // If packets were used, the record parser may still hold a partial record
    // only when the source was truncated; a complete score flushes cleanly.
    this.parser.flush();
    this.framer.flush();
    this.window.finish();
    return this.window;
  }

  get snapshot() {
    return this.window.snapshot();
  }
}

// Convenience: run the whole packetized delivery list through a fresh pipeline.
export function replayPackets(packets, options = {}) {
  const pipe = new IngestionPipeline(options);
  for (const p of packets) pipe.feedPacket(p);
  pipe.finish();
  return pipe;
}
