import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_TAG,
  encodeLegacyBookBegin,
  decodeLegacyBookBegin,
  encodeLegacySeatHeader,
  decodeLegacySeatHeader,
  encodeLegacyRename,
  decodeLegacyRename,
  encodeLegacyHandoff,
  decodeLegacyHandoff,
  encodeLegacyBookEnd,
  decodeLegacyBookEnd,
  decodeLegacyRecord,
  LegacyBookStream,
  decodeLegacyBookWhole,
  decodeLegacyChunks,
  LegacyProtocolError,
  HANDOFF_STATUS,
} from '../src/legacy-format.js';

function minimalBook({ holderName = '赵明诚', partName = '第一小提琴' } = {}) {
  return Buffer.concat([
    encodeLegacyBookBegin({ bookId: 'LB1', seasonYear: 2001, seatCount: 1 }),
    encodeLegacySeatHeader({ seatNo: 1, group: '弦乐组', partName, validFromMeasure: 0, validToMeasure: 64, empty: false }),
    encodeLegacyRename({ renameId: 1, measure: 16, seatNo: 1, name: '第二小提琴', swapId: 'SW1', side: 0 }),
    encodeLegacyHandoff({
      handoffId: 1, seatNo: 1, partName: '第二小提琴', holderName,
      measure: 20, firstMeasure: 18, lastMeasure: 24, firstPage: 1, lastPage: 3,
      status: HANDOFF_STATUS.ACTIVE, scoreId: 'P1',
    }),
    encodeLegacyBookEnd({ recordCount: 4 }),
  ]);
}

describe('legacy part-book codecs', () => {
  test('every record round-trips including CJK names', () => {
    const begin = decodeLegacyBookBegin(encodeLegacyBookBegin({ bookId: 'LBx', seasonYear: 1998, seatCount: 9 }).subarray(5));
    assert.deepEqual(begin, { bookId: 'LBx', seasonYear: 1998, seatCount: 9 });

    const header = decodeLegacySeatHeader(
      encodeLegacySeatHeader({ seatNo: 3, group: '木管组', partName: '长笛', validFromMeasure: 4, validToMeasure: 80, empty: true }).subarray(5),
    );
    assert.equal(header.partName, '长笛');
    assert.equal(header.empty, true);

    const rename = decodeLegacyRename(
      encodeLegacyRename({ renameId: 7, measure: 12, seatNo: 3, name: '短笛', swapId: '', side: 0 }).subarray(5),
    );
    assert.equal(rename.name, '短笛');
    assert.equal(rename.swapId, null);

    const h = decodeLegacyHandoff(
      encodeLegacyHandoff({
        handoffId: 9, seatNo: 3, partName: '短笛', holderName: '钱若水',
        measure: 30, firstMeasure: 28, lastMeasure: 40, firstPage: 2, lastPage: 5,
        status: HANDOFF_STATUS.VOID, scoreId: 'P9',
      }).subarray(5),
    );
    assert.equal(h.holderName, '钱若水');
    assert.equal(h.status, HANDOFF_STATUS.VOID);

    assert.equal(decodeLegacyBookEnd(encodeLegacyBookEnd({ recordCount: 3 }).subarray(5)).recordCount, 3);
  });

  test('decodeLegacyRecord dispatches every tag', () => {
    assert.equal(decodeLegacyRecord(LEGACY_TAG.BOOK_BEGIN, encodeLegacyBookBegin({ bookId: 'a', seasonYear: 1, seatCount: 1 }).subarray(5)).kind, 'book-begin');
    assert.throws(() => decodeLegacyRecord(0x7f, Buffer.alloc(0)), LegacyProtocolError);
  });

  test('whole decode applies the rename timeline to seat names', () => {
    const book = decodeLegacyBookWhole(minimalBook());
    assert.equal(book.bookId, 'LB1');
    assert.equal(book.seatNameAt(1, 10), '第一小提琴');
    assert.equal(book.seatNameAt(1, 20), '第二小提琴');
    assert.equal(book.handoffs.length, 1);
    assert.equal(book.renameSchedule.length, 1);
  });

  test('a CJK holder name split across two feeds reassembles intact', () => {
    const bytes = minimalBook({ holderName: '欧阳娜娜' });
    // Locate the holder name value: handoff record header(5) + u32+u16+str16(part) ...
    // Easier: try every cut inside a multibyte sequence and confirm identity.
    const cuts = [];
    for (let i = 1; i < bytes.length - 1; i++) {
      const cont = (bytes[i] & 0xc0) === 0x80;
      const start = (bytes[i - 1] & 0xe0) === 0xe0 || (bytes[i - 1] & 0xf0) === 0xe0;
      if (cont && start) cuts.push(i);
    }
    assert.ok(cuts.length > 0);
    const ref = decodeLegacyBookWhole(bytes);
    for (const cut of cuts) {
      const book = decodeLegacyChunks([bytes.subarray(0, cut), bytes.subarray(cut)]);
      assert.equal(book.handoffs[0].holderName, ref.handoffs[0].holderName);
      assert.equal(book.handoffs[0].partName, ref.handoffs[0].partName);
    }
  });

  test('byte-at-a-time feeding yields the same parsed book', () => {
    const bytes = minimalBook();
    const stream = new LegacyBookStream();
    for (let i = 0; i < bytes.length; i++) stream.feed(bytes.subarray(i, i + 1));
    const book = stream.flush();
    assert.equal(book.handoffs.length, 1);
    assert.equal(book.handoffs[0].holderName, '赵明诚');
    assert.equal(stream.pendingBytes, 0);
  });

  test('duplicate renameId is idempotent; duplicate handoffId is rejected', () => {
    const stream = new LegacyBookStream();
    stream.feed(encodeLegacyBookBegin({ bookId: 'LB2', seasonYear: 2002, seatCount: 1 }));
    stream.feed(encodeLegacySeatHeader({ seatNo: 1, group: 'G', partName: 'A', validFromMeasure: 0, validToMeasure: 10, empty: false }));
    const cmd = encodeLegacyRename({ renameId: 1, measure: 4, seatNo: 1, name: 'B', swapId: null, side: 0 });
    stream.feed(cmd);
    stream.feed(cmd);
    assert.equal(stream.book.renameSchedule.length, 1);

    const h = encodeLegacyHandoff({ handoffId: 1, seatNo: 1, partName: 'B', holderName: 'x', measure: 5, firstMeasure: 5, lastMeasure: 6, firstPage: 1, lastPage: 1, status: 1, scoreId: '' });
    stream.feed(h);
    assert.throws(() => stream.feed(h), LegacyProtocolError);
  });

  test('handoff referencing an unknown seat is rejected', () => {
    const stream = new LegacyBookStream();
    stream.feed(encodeLegacyBookBegin({ bookId: 'LB3', seasonYear: 2003, seatCount: 0 }));
    assert.throws(
      () => stream.feed(encodeLegacyHandoff({ handoffId: 1, seatNo: 99, partName: 'A', holderName: 'x', measure: 1, firstMeasure: 1, lastMeasure: 2, firstPage: 1, lastPage: 1, status: 1, scoreId: '' })),
      LegacyProtocolError,
    );
  });

  test('conflicting duplicate seat header is a conflict, identical header is idempotent', () => {
    const stream = new LegacyBookStream();
    stream.feed(encodeLegacyBookBegin({ bookId: 'LB4', seasonYear: 2004, seatCount: 1 }));
    const hdr = encodeLegacySeatHeader({ seatNo: 1, group: 'G', partName: 'A', validFromMeasure: 0, validToMeasure: 10, empty: false });
    stream.feed(hdr);
    stream.feed(hdr);
    assert.equal(stream.book.stats.duplicateHeaders, 1);
    assert.throws(
      () => stream.feed(encodeLegacySeatHeader({ seatNo: 1, group: 'H', partName: 'A', validFromMeasure: 0, validToMeasure: 10, empty: false })),
      LegacyProtocolError,
    );
  });
});
