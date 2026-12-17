import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'darwin')(
  'retries a direct analysis when the combined process tree exceeds its budget',
  async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-direct-budget-'));
    const script = path.join(dir, 'fixture.mjs');
    const marker = path.join(dir, 'retry');
    const moduleUrl = pathToFileURL(
      path.resolve('dist/core/analysis/analysis-direct-supervisor.js'),
    ).href;
    await fs.writeFile(
      script,
      `
    import fs from 'node:fs';
    if (process.env.ONTOINDEX_DIRECT_ANALYSIS_PARENT) {
      const retry = process.env.ONTOINDEX_EMBED_SUB_BATCH === '1';
      if (retry) fs.writeFileSync(${JSON.stringify(marker)}, 'yes');
      const memory = Buffer.alloc((retry ? 1 : 300) * 1024 * 1024, 1);
      setTimeout(() => { if (!memory[0]) process.exitCode = 1; }, 2500);
    } else {
      const memory = Buffer.alloc(300 * 1024 * 1024, 1);
      const { superviseDirectAnalysis } = await import(${JSON.stringify(moduleUrl)});
      const code = await superviseDirectAnalysis();
      if (!memory[0]) process.exitCode = 1; else process.exitCode = code;
    }
  `,
    );
    try {
      const child = spawn(process.execPath, [script], {
        env: { ...process.env, ONTOINDEX_HOME: dir, ONTOINDEX_ANALYSIS_MEMORY_MB: '512' },
        stdio: 'pipe',
      });
      let stderr = '';
      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(code, stderr).toBe(0);
      expect(stderr).toContain('Analysis memory budget exceeded');
      expect(await fs.readFile(marker, 'utf8')).toBe('yes');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);
