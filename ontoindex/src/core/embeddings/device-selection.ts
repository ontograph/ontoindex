import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { cpus, release, totalmem } from 'node:os';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);

export interface DeviceMeasurement {
  elapsed: number;
  vectors: number[];
}

export function acceleratorIsSuitable(
  cpu: DeviceMeasurement,
  accelerator: DeviceMeasurement,
  dimensions: number,
): boolean {
  if (
    !Number.isFinite(cpu.elapsed) ||
    cpu.elapsed <= 0 ||
    !Number.isFinite(accelerator.elapsed) ||
    accelerator.elapsed <= 0 ||
    accelerator.elapsed >= cpu.elapsed * 0.9 ||
    cpu.vectors.length !== dimensions * 2 ||
    accelerator.vectors.length !== cpu.vectors.length
  )
    return false;
  for (let i = 0; i < cpu.vectors.length; i++) {
    if (
      !Number.isFinite(cpu.vectors[i]) ||
      !Number.isFinite(accelerator.vectors[i]) ||
      Math.abs(cpu.vectors[i] - accelerator.vectors[i]) > 0.0001
    )
      return false;
  }
  for (let row = 0; row < 2; row++) {
    let dot = 0;
    let cpuNorm = 0;
    let acceleratorNorm = 0;
    for (let i = row * dimensions; i < (row + 1) * dimensions; i++) {
      dot += cpu.vectors[i] * accelerator.vectors[i];
      cpuNorm += cpu.vectors[i] ** 2;
      acceleratorNorm += accelerator.vectors[i] ** 2;
    }
    if (
      cpuNorm < 1e-12 ||
      acceleratorNorm < 1e-12 ||
      dot / Math.sqrt(cpuNorm * acceleratorNorm) < 0.99999
    )
      return false;
  }
  return true;
}

export async function selectEmbeddingDevice(
  accelerator: 'cuda' | 'dml' | 'coreml',
  model: string,
  revision: string,
  dimensions: number,
  cacheDir: string,
): Promise<'cpu' | 'cuda' | 'dml' | 'coreml'> {
  const worker = fileURLToPath(new URL('./device-probe.js', import.meta.url));
  let cacheFile: string | undefined;
  if (revision) {
    try {
      const require = createRequire(import.meta.url);
      const transformers = require.resolve('@huggingface/transformers');
      const ort = createRequire(transformers).resolve('onnxruntime-node');
      const dependencies = await Promise.all([stat(transformers), stat(ort)]);
      const key = createHash('sha256')
        .update(
          JSON.stringify([
            3,
            accelerator,
            model,
            revision,
            dimensions,
            process.platform,
            process.arch,
            process.version,
            release(),
            cpus()[0]?.model,
            totalmem(),
            ...dependencies.map((item) => [item.size, item.mtimeMs]),
          ]),
        )
        .digest('hex');
      cacheFile = join(cacheDir, 'ontoindex-device-v1', `${key}.json`);
      const saved = JSON.parse(await readFile(cacheFile, 'utf8')) as {
        device?: string;
        measuredAt?: number;
      };
      if (
        (saved.device === 'cpu' || saved.device === accelerator) &&
        typeof saved.measuredAt === 'number' &&
        Date.now() >= saved.measuredAt &&
        Date.now() - saved.measuredAt < 7 * 24 * 60 * 60 * 1000
      )
        return saved.device;
    } catch {
      // Missing or unreadable cache must never prevent embedding.
    }
  }
  const measure = async (device: string): Promise<DeviceMeasurement> => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [worker, device, model, revision, cacheDir],
      {
        timeout: 90_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, NODE_ENV: 'production' },
      },
    );
    return JSON.parse(stdout) as DeviceMeasurement;
  };
  try {
    const cpu = await measure('cpu');
    const candidate = await measure(accelerator);
    const selected = acceleratorIsSuitable(cpu, candidate, dimensions) ? accelerator : 'cpu';
    if (cacheFile) {
      try {
        await mkdir(join(cacheDir, 'ontoindex-device-v1'), { recursive: true, mode: 0o700 });
        const temporary = `${cacheFile}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify({ device: selected, measuredAt: Date.now() }), {
          mode: 0o600,
        });
        await rename(temporary, cacheFile);
      } catch {
        // Selection is still usable if caching fails.
      }
    }
    return selected;
  } catch {
    return 'cpu';
  }
}
