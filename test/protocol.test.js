import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAGIC,
  encodeRecord,
  encodePacket,
  decodePacket,
  PacketFramer,
  encodeTrackHeader,
  decodeTrackHeader,
  encodeRename,
  decodeRename,
  encodeSegment,
  decodeSegment,
  PacketCrcError,
  ProtocolError,
} from '../src/protocol.js';
import { crc32 } from '../src/binary.js';

describe('binary protocol codecs', () => {
  test('crc32 is the standard IEEE value', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });

  test('TLV record round-trips a CJK track header', () => {
    const h = {
      trackNo: 7,
      group: '弦乐组',
      startBeat: 32,
      endBeat: 128,
      name: '第一小提琴',
      empty: false,
    };
    const rec = encodeTrackHeader(h);
    assert.equal(rec[0], 0x02);
    assert.equal(rec.readUInt32BE(1), rec.length - 5);
    const back = decodeTrackHeader(rec.subarray(5));
    assert.deepEqual(back, { ...h, flags: 0 });
  });

  test('rename and segment records round-trip', () => {
    const cmd = { renameId: 42, beat: 64, trackNo: 3, name: '第二小提琴', swapId: 'SW-1', side: 1 };
    const r = decodeRename(encodeRename(cmd).subarray(5));
    assert.deepEqual(r, cmd);

    const s = {
      id: 99, trackNo: 3, startBeat: 8, endBeat: 12, confirmed: true,
      kind: 0, pitch: 67, audio: Buffer.from([0, 1, 2, 255, 128]),
    };
    const d = decodeSegment(encodeSegment(s).subarray(5));
    assert.equal(d.id, s.id);
    assert.equal(d.confirmed, true);
    assert.deepEqual(d.audio, s.audio);
  });

  test('packet round-trip and CRC verification', () => {
    const pkt = { streamId: 1, seq: 0, shardId: 7, flags: 1, payload: Buffer.from('汉字payload-✓') };
    const wire = encodePacket(pkt);
    assert.equal(wire.readUInt16BE(0), MAGIC);
    const { packet, packetLen } = decodePacket(wire);
    assert.equal(packetLen, wire.length);
    assert.equal(packet.streamId, 1);
    assert.equal(packet.shardId, 7);
    assert.equal(packet.flags, 1);
    assert.deepEqual(packet.payload, pkt.payload);
    assert.equal(packet.payloadCrc, crc32(pkt.payload));

    const corrupted = Buffer.from(wire);
    corrupted[24] ^= 0xff; // flip a payload byte
    assert.throws(() => decodePacket(corrupted), PacketCrcError);
  });

  test('decodePacket rejects bad magic and truncated packets', () => {
    assert.throws(() => decodePacket(Buffer.alloc(10)), ProtocolError);
    const wire = encodePacket({ streamId: 1, seq: 1, shardId: 1, payload: Buffer.alloc(100) });
    assert.throws(() => decodePacket(wire.subarray(0, wire.length - 4)), /truncated/);
    const bad = Buffer.from(wire);
    bad.writeUInt16BE(0x1234, 0);
    assert.throws(() => decodePacket(bad), /magic/);
  });

  test('PacketFramer extracts packets across arbitrary byte chunks', () => {
    const wires = [
      encodePacket({ streamId: 1, seq: 0, shardId: 1, payload: Buffer.from('aaa') }),
      encodePacket({ streamId: 1, seq: 1, shardId: 2, payload: Buffer.from('bbbb') }),
      encodePacket({ streamId: 1, seq: 2, shardId: 3, payload: Buffer.from('c'.repeat(5000)) }),
    ];
    const wire = Buffer.concat(wires);
    const framer = new PacketFramer();
    const got = [];
    for (let i = 0; i < wire.length; i += 7) {
      got.push(...framer.feed(wire.subarray(i, i + 7)));
    }
    framer.flush();
    assert.equal(got.length, 3);
    assert.deepEqual(got.map((p) => p.shardId), [1, 2, 3]);
    assert.deepEqual(got[2].payload, Buffer.from('c'.repeat(5000)));
  });

  test('encodeRecord rejects nothing and keeps length prefix honest', () => {
    const body = Buffer.from([1, 2, 3]);
    const rec = encodeRecord(0x09, body);
    assert.equal(rec.length, 8);
    assert.deepEqual(rec.subarray(5), body);
  });
});
