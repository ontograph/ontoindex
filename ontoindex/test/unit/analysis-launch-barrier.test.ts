import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('analysis launch barrier', () => {
  it('does not execute the analyzer until its owner releases the barrier', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-barrier-test-'));
    const marker = path.join(dir, 'executed');
    const barrier = pathToFileURL(
      path.resolve('dist/core/analysis/analysis-launch-barrier.js'),
    ).href;
    const child = spawn(
      process.execPath,
      [
        '--import',
        barrier,
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'yes')`,
      ],
      {
        env: {
          ...process.env,
          ONTOINDEX_ANALYSIS_BARRIER_DIR: dir,
          ONTOINDEX_ANALYSIS_BARRIER_TOKEN: 'secret',
          ONTOINDEX_ANALYSIS_BARRIER_PARENT: String(process.pid),
        },
        stdio: 'ignore',
      },
    );
    const done = new Promise<number | null>((resolve) => child.once('exit', resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(fs.access(marker)).rejects.toThrow();
      await fs.writeFile(path.join(dir, 'release'), 'secret');
      expect(await done).toBe(0);
      expect(await fs.readFile(marker, 'utf8')).toBe('yes');
    } finally {
      child.kill();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
