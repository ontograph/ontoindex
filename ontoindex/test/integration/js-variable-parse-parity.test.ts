import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';

let directory: string | undefined;
afterEach(() => {
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

it('retains each JS and TS declarator in both parser paths without duplicate functions', async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ontoindex-declarators-'));
  for (const ext of ['js', 'ts']) {
    fs.writeFileSync(
      path.join(directory, `sample.${ext}`),
      'const alpha = 1, beta = 2; let first = 3, second = 4; var third = 5, fourth = 6; const fn = () => 1, other = 7;',
    );
  }
  const snapshots = [];
  for (const skipWorkers of [true, false]) {
    const result = await runPipelineFromRepo(directory, () => {}, {
      skipGraphPhases: true,
      skipWorkers,
      ...(skipWorkers ? {} : { workerThresholdsForTest: { minFiles: 1, minBytes: 0 } }),
    });
    expect(result.usedWorkerPool).toBe(!skipWorkers);
    const nodes = [...result.graph.iterNodes()].filter((node) =>
      ['Const', 'Variable', 'Function'].includes(node.label),
    );
    snapshots.push(
      nodes
        .map((node) => `${node.properties.filePath}:${node.label}:${node.properties.name}`)
        .sort(),
    );
    for (const name of ['alpha', 'beta', 'first', 'second', 'third', 'fourth', 'other']) {
      expect(nodes.filter((node) => node.properties.name === name)).toHaveLength(2);
    }
    expect(nodes.filter((node) => node.properties.name === 'fn').map((node) => node.label)).toEqual(
      ['Function', 'Function'],
    );
  }
  expect(snapshots[1]).toEqual(snapshots[0]);
}, 120_000);
