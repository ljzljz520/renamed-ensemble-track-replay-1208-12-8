import { Worker } from 'node:worker_threads';

// Run one legacy-book migration in a worker thread. The chunk list is
// transferred as zero-copy ArrayBuffers; the roster snapshot is small.
export function runMigrationWorker(chunks, rosterSnapshot, { id = 0, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./migration-worker.js', import.meta.url));
    const transferable = chunks.map((c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
    });
    const wireChunks = transferable.map((ab) => Buffer.from(ab));
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        worker.terminate();
        reject(new Error('migration worker timed out'));
      }
    }, timeoutMs);
    worker.on('message', (m) => {
      if (m?.type === 'result' && m.id === id) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate().then(() => resolve(m), reject);
      }
    });
    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    worker.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`migration worker exited with code ${code}`));
      }
    });
    worker.postMessage({ type: 'migrate-book', id, chunks: wireChunks, roster: rosterSnapshot }, transferable);
  });
}
