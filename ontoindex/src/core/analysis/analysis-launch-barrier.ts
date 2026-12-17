import fs from 'node:fs';
import { isMainThread } from 'node:worker_threads';

if (isMainThread) {
  const directory = process.env.ONTOINDEX_ANALYSIS_BARRIER_DIR;
  const token = process.env.ONTOINDEX_ANALYSIS_BARRIER_TOKEN;
  const owner = Number(process.env.ONTOINDEX_ANALYSIS_BARRIER_PARENT);
  delete process.env.ONTOINDEX_ANALYSIS_BARRIER_DIR;
  delete process.env.ONTOINDEX_ANALYSIS_BARRIER_TOKEN;
  delete process.env.ONTOINDEX_ANALYSIS_BARRIER_PARENT;
  if (!directory || !token || !Number.isSafeInteger(owner) || owner <= 1)
    throw new Error('Invalid analysis launch barrier');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 30000;
  let released = false;
  while (Date.now() < deadline) {
    if (process.ppid !== owner) throw new Error('Analysis runner exited before launch');
    try {
      if (fs.readFileSync(`${directory}/release`, 'utf8') === token) {
        released = true;
        break;
      }
    } catch {
      /* Wait for runner. */
    }
    Atomics.wait(wait, 0, 0, 20);
  }
  if (!released) throw new Error('Analysis launch barrier timed out');
}
