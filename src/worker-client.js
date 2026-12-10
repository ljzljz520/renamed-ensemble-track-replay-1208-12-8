import { Worker } from 'node:worker_threads';

export function runWireWorker(wire, { id = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url));
    const ab = wire.buffer.slice(wire.byteOffset, wire.byteOffset + wire.length);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        worker.terminate();
        reject(new Error('wire worker timed out'));
      }
    }, 120000);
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
        reject(new Error(`wire worker exited with code ${code}`));
      }
    });
    worker.postMessage({ type: 'process-wire', id, buffer: ab }, [ab]);
  });
}
