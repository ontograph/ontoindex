import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  analysisServiceBudgets,
  registerAnalysisService,
} from '../../src/core/analysis/analysis-services.js';

const previousHome = process.env.ONTOINDEX_HOME;
const previousLimit = process.env.ONTOINDEX_ANALYSIS_MEMORY_MB;
let temporary: string | undefined;
afterEach(async () => {
  if (previousHome === undefined) delete process.env.ONTOINDEX_HOME;
  else process.env.ONTOINDEX_HOME = previousHome;
  if (previousLimit === undefined) delete process.env.ONTOINDEX_ANALYSIS_MEMORY_MB;
  else process.env.ONTOINDEX_ANALYSIS_MEMORY_MB = previousLimit;
  if (temporary) await fs.rm(temporary, { recursive: true, force: true });
  temporary = undefined;
});

describe('shared analysis service budget', () => {
  it.skipIf(process.platform !== 'darwin')(
    'registers a live service and its configured budget',
    async () => {
      temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'ontoindex-service-budget-'));
      process.env.ONTOINDEX_HOME = temporary;
      process.env.ONTOINDEX_ANALYSIS_MEMORY_MB = '1024';
      await registerAnalysisService();
      expect(await analysisServiceBudgets()).toEqual({ pids: [process.pid], budget: 1024 ** 3 });
      const moduleUrl = pathToFileURL(path.resolve('dist/core/analysis/analysis-services.js')).href;
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {registerAnalysisService} from ${JSON.stringify(moduleUrl)}; await registerAnalysisService(); setInterval(()=>{},1000);`,
        ],
        {
          env: { ...process.env, ONTOINDEX_ANALYSIS_MEMORY_MB: '512' },
          stdio: 'ignore',
        },
      );
      try {
        const file = path.join(temporary, 'analysis-services-v1', `${child.pid}.json`);
        for (let i = 0; i < 100; i++) {
          if (
            await fs.access(file).then(
              () => true,
              () => false,
            )
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const result = await analysisServiceBudgets();
        expect(result.pids).toEqual(expect.arrayContaining([process.pid, child.pid]));
        expect(result.budget).toBe(512 * 1024 ** 2);
      } finally {
        child.kill();
        await once(child, 'exit');
      }
    },
  );
});
