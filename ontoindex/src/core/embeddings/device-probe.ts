import { pipeline, env } from '@huggingface/transformers';
import { performance } from 'node:perf_hooks';

const [device, model, revision, cacheDir] = process.argv.slice(2);
env.allowLocalModels = false;
env.cacheDir = cacheDir;
const extractor = await pipeline('feature-extraction', model, {
  device: device as 'cpu' | 'cuda' | 'dml' | 'coreml',
  dtype: 'fp32',
  ...(revision ? { revision } : {}),
});
const inputs = [
  'function findUser(id) { return users.find(user => user.id === id); } '.repeat(8),
  'class IndexWriter { async save(items) { await this.database.insert(items); } } '.repeat(8),
];
await extractor(inputs, { pooling: 'mean', normalize: true });
const samples: number[] = [];
let result = await extractor(inputs, { pooling: 'mean', normalize: true });
for (let i = 0; i < 3; i++) {
  const start = performance.now();
  result = await extractor(inputs, { pooling: 'mean', normalize: true });
  samples.push(performance.now() - start);
}
const elapsed = samples.sort((a, b) => a - b)[1];
process.stdout.write(
  JSON.stringify({ elapsed, vectors: Array.from(result.data as ArrayLike<number>) }),
);
await extractor.dispose();
