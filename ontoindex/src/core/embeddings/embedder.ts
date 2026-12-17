/**
 * Embedder Module
 *
 * Singleton factory for transformers.js embedding pipeline.
 * Handles model loading, caching, and both single and batch embedding operations.
 *
 * Uses snowflake-arctic-embed-xs by default (22M params, 384 dims, ~90MB)
 */

// Suppress ONNX Runtime native warnings (e.g. VerifyEachNodeIsAssignedToAnEp)
// Must be set BEFORE onnxruntime-node is imported by transformers.js
// Level 3 = Error only (skips Warning/Info)
if (!process.env.ORT_LOG_LEVEL) {
  process.env.ORT_LOG_LEVEL = '3';
}

import { DEFAULT_EMBEDDING_CONFIG, type EmbeddingConfig, type ModelProgress } from './types.js';
import { isHttpMode, getHttpDimensions, httpEmbed } from './http-client.js';
import { isCudaAvailable } from './cuda-probe.js';
import { selectEmbeddingDevice } from './device-selection.js';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface FeatureExtractionPipeline {
  (
    input: string | string[],
    options: {
      pooling: 'mean';
      normalize: true;
    },
  ): Promise<{ data: ArrayLike<number> }>;
  dispose?: () => void | Promise<void>;
}

// Module-level state for singleton pattern
let embedderInstance: FeatureExtractionPipeline | null = null;
let isInitializing = false;
let initPromise: Promise<FeatureExtractionPipeline> | null = null;
type Device = 'dml' | 'cuda' | 'coreml' | 'cpu' | 'wasm';
let currentDevice: Device | null = null;
let activeIdentity: string | null = null;
let activeConfig: EmbeddingConfig | null = null;

function hasCoreMLProvider(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const require = createRequire(import.meta.url);
    const transformerRequire = createRequire(require.resolve('@huggingface/transformers'));
    const ort = transformerRequire('onnxruntime-node') as {
      listSupportedBackends?: () => Array<{ name: string; bundled: boolean }>;
    };
    return (
      ort
        .listSupportedBackends?.()
        .some((backend) => backend.name === 'coreml' && backend.bundled) ?? false
    );
  } catch {
    return false;
  }
}

/**
 * Progress callback type for model loading
 */
type ModelProgressCallback = (progress: ModelProgress) => void;

type FeatureExtractionPipelineFactory = (
  task: 'feature-extraction',
  model: string,
  options: {
    device: Device;
    dtype: 'fp32';
    revision?: string;
    progress_callback?: (data: unknown) => void;
    session_options: { logSeverityLevel: number };
  },
) => Promise<FeatureExtractionPipeline>;

interface TransformersModule {
  pipeline: FeatureExtractionPipelineFactory;
  env: {
    allowLocalModels: boolean;
    cacheDir?: string;
  };
}

let transformersModulePromise: Promise<TransformersModule> | null = null;

async function loadTransformers(): Promise<TransformersModule> {
  transformersModulePromise ??= import('@huggingface/transformers')
    .then((module) => module as unknown as TransformersModule)
    .catch((error: unknown) => {
      transformersModulePromise = null;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        'Local embeddings require optional packages @huggingface/transformers and onnxruntime-node. ' +
          'Install them next to ontoindex, or configure HTTP embeddings with ' +
          'ONTOINDEX_EMBEDDING_URL and ONTOINDEX_EMBEDDING_MODEL. ' +
          `Original error: ${reason}`,
      );
    });
  return transformersModulePromise;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const toModelProgressStatus = (value: unknown): ModelProgress['status'] => {
  if (typeof value === 'string' && value.length > 0) return value as ModelProgress['status'];
  return 'progress';
};

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

const optionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;

/**
 * Get the current device being used for inference
 */
const getCurrentDevice = (): Device | null => currentDevice;

/**
 * Initialize the embedding model
 * Uses singleton pattern - only loads once, subsequent calls return cached instance
 *
 * @param onProgress - Optional callback for model download progress
 * @param config - Optional configuration override
 * @param forceDevice - Force a specific device
 * @returns Promise resolving to the embedder pipeline
 */
export const initEmbedder = async (
  onProgress?: ModelProgressCallback,
  config: Partial<EmbeddingConfig> = {},
  forceDevice?: Device,
): Promise<FeatureExtractionPipeline> => {
  if (isHttpMode()) {
    throw new Error(
      'initEmbedder() should not be called in HTTP mode. ' +
        'Use embedText()/embedBatch() which handle HTTP transparently.',
    );
  }

  const finalConfig = { ...DEFAULT_EMBEDDING_CONFIG, ...config };
  const configuredDevice = process.env.ONTOINDEX_EMBEDDING_DEVICE;
  if (
    configuredDevice &&
    !['auto', 'cpu', 'wasm', 'dml', 'cuda', 'coreml'].includes(configuredDevice)
  ) {
    throw new Error(`Invalid ONTOINDEX_EMBEDDING_DEVICE: ${configuredDevice}`);
  }
  const identity = JSON.stringify([
    finalConfig.modelId,
    process.env.ONTOINDEX_EMBEDDING_REVISION ?? '',
    finalConfig.dimensions,
  ]);
  if ((embedderInstance || isInitializing) && activeIdentity !== identity) {
    throw new Error(
      'Embedding model identity differs from the initialized model; dispose it before changing model or revision.',
    );
  }
  // Return existing instance if available
  if (embedderInstance) {
    return embedderInstance;
  }

  // If already initializing, wait for that promise
  if (isInitializing && initPromise) {
    return initPromise;
  }

  isInitializing = true;
  activeIdentity = identity;
  activeConfig = finalConfig;

  // On Windows, use DirectML for GPU acceleration (via DirectX12)
  // CUDA is only available on Linux x64 with onnxruntime-node
  // Probe for CUDA first — ONNX Runtime crashes (uncatchable native error)
  // if we attempt CUDA without the required shared libraries
  const isWindows = process.platform === 'win32';
  const gpuDevice = isWindows
    ? 'dml'
    : hasCoreMLProvider()
      ? 'coreml'
      : isCudaAvailable()
        ? 'cuda'
        : 'cpu';
  let requestedDevice =
    forceDevice ||
    (finalConfig.device === 'auto'
      ? configuredDevice && configuredDevice !== 'auto'
        ? (configuredDevice as Device)
        : gpuDevice
      : finalConfig.device);

  initPromise = (async () => {
    try {
      if (
        !forceDevice &&
        finalConfig.device === 'auto' &&
        (!configuredDevice || configuredDevice === 'auto') &&
        requestedDevice !== 'cpu'
      ) {
        requestedDevice = await selectEmbeddingDevice(
          requestedDevice as 'cuda' | 'dml' | 'coreml',
          finalConfig.modelId,
          process.env.ONTOINDEX_EMBEDDING_REVISION ?? '',
          finalConfig.dimensions,
          process.env.HF_HOME ?? join(homedir(), '.cache', 'huggingface'),
        );
      }
      const { pipeline, env } = await loadTransformers();
      const createFeatureExtractionPipeline: FeatureExtractionPipelineFactory = pipeline;

      // Configure transformers.js environment
      env.allowLocalModels = false;
      // Default cache to user-writable location. transformers.js defaults to
      // ./node_modules/.cache inside its own install dir, which is unwritable
      // when ontoindex is installed globally (e.g. /usr/lib/node_modules/).
      // Respect HF_HOME if set, otherwise fall back to ~/.cache/huggingface.
      env.cacheDir = process.env.HF_HOME ?? join(homedir(), '.cache', 'huggingface');

      const isDev = process.env.NODE_ENV === 'development';
      if (isDev) {
        console.log(`🧠 Loading embedding model: ${finalConfig.modelId}`);
      }

      const progressCallback = onProgress
        ? (data: unknown) => {
            const record = isRecord(data) ? data : {};
            const progress: ModelProgress = {
              status: toModelProgressStatus(record.status),
              file: optionalString(record.file),
              progress: optionalNumber(record.progress),
              loaded: optionalNumber(record.loaded),
              total: optionalNumber(record.total),
            };
            onProgress(progress);
          }
        : undefined;

      // Try GPU first if auto, fall back to CPU
      // Windows: dml (DirectML/DirectX12), Linux: cuda
      const devicesToTry: Device[] =
        requestedDevice === 'dml' || requestedDevice === 'cuda' || requestedDevice === 'coreml'
          ? [requestedDevice, 'cpu']
          : [requestedDevice as 'cpu' | 'wasm'];

      for (const device of devicesToTry) {
        try {
          if (isDev && device === 'dml') {
            console.log('🔧 Trying DirectML (DirectX12) GPU backend...');
          } else if (isDev && device === 'cuda') {
            console.log('🔧 Trying CUDA GPU backend...');
          } else if (isDev && device === 'cpu') {
            console.log('🔧 Using CPU backend...');
          } else if (isDev && device === 'wasm') {
            console.log('🔧 Using WASM backend (slower)...');
          }

          const candidate = await createFeatureExtractionPipeline(
            'feature-extraction',
            finalConfig.modelId,
            {
              device: device,
              dtype: 'fp32',
              ...(process.env.ONTOINDEX_EMBEDDING_REVISION
                ? { revision: process.env.ONTOINDEX_EMBEDDING_REVISION }
                : {}),
              progress_callback: progressCallback,
              session_options: { logSeverityLevel: 3 },
            },
          );
          try {
            if (device !== 'cpu' && device !== 'wasm') {
              const probe = await candidate('embedding provider check', {
                pooling: 'mean',
                normalize: true,
              });
              if (
                probe.data.length !== finalConfig.dimensions ||
                !Array.from(probe.data).every(Number.isFinite)
              ) {
                throw new Error('Embedding provider returned an invalid probe vector');
              }
            }
          } catch (error) {
            await candidate.dispose?.();
            throw error;
          }
          embedderInstance = candidate;
          currentDevice = device;

          if (isDev) {
            const label =
              device === 'dml'
                ? 'GPU (DirectML/DirectX12)'
                : device === 'cuda'
                  ? 'GPU (CUDA)'
                  : device.toUpperCase();
            console.log(`✅ Using ${label} backend`);
            console.log('✅ Embedding model loaded successfully');
          }

          return embedderInstance!;
        } catch (deviceError) {
          if (isDev && (device === 'cuda' || device === 'dml')) {
            const gpuType = device === 'dml' ? 'DirectML' : 'CUDA';
            console.log(`⚠️  ${gpuType} not available, falling back to CPU...`);
          }
          // Continue to next device in list
          if (device === devicesToTry[devicesToTry.length - 1]) {
            throw deviceError; // Last device failed, propagate error
          }
        }
      }

      throw new Error('No suitable device found for embedding model');
    } catch (error) {
      isInitializing = false;
      initPromise = null;
      embedderInstance = null;
      activeIdentity = null;
      activeConfig = null;
      throw error;
    } finally {
      isInitializing = false;
    }
  })();

  return initPromise;
};

/**
 * Check if the embedder is initialized and ready
 */
export const isEmbedderReady = (): boolean => {
  return isHttpMode() || embedderInstance !== null;
};

/**
 * Get the effective embedding dimensions.
 * In HTTP mode, uses ONTOINDEX_EMBEDDING_DIMS if set, otherwise the default.
 */
export const getEmbeddingDimensions = (): number => {
  if (isHttpMode()) {
    return getHttpDimensions() ?? DEFAULT_EMBEDDING_CONFIG.dimensions;
  }
  return DEFAULT_EMBEDDING_CONFIG.dimensions;
};

/**
 * Get the embedder instance (throws if not initialized)
 */
export const getEmbedder = (): FeatureExtractionPipeline => {
  if (isHttpMode()) {
    throw new Error(
      'getEmbedder() is not available in HTTP embedding mode. Use embedText()/embedBatch() instead.',
    );
  }
  if (!embedderInstance) {
    throw new Error('Embedder not initialized. Call initEmbedder() first.');
  }
  return embedderInstance;
};

/**
 * Embed a single text string
 *
 * @param text - Text to embed
 * @returns Float32Array of embedding vector
 */
export const embedText = async (text: string): Promise<Float32Array> => {
  if (isHttpMode()) {
    const [vec] = await httpEmbed([text]);
    return vec;
  }

  const result = await runInference(text);

  // Result is a Tensor, convert to Float32Array
  return new Float32Array(result.data as ArrayLike<number>);
};

/**
 * Embed multiple texts in a single batch
 * More efficient than calling embedText multiple times
 *
 * @param texts - Array of texts to embed
 * @returns Array of Float32Array embedding vectors
 */
export const embedBatch = async (texts: string[]): Promise<Float32Array[]> => {
  if (texts.length === 0) {
    return [];
  }

  if (isHttpMode()) {
    return httpEmbed(texts);
  }

  const result = await runInference(texts);

  // Result shape is [batch_size, dimensions]
  // Need to split into individual vectors
  const data = result.data as ArrayLike<number>;
  const dimensions = activeConfig?.dimensions ?? DEFAULT_EMBEDDING_CONFIG.dimensions;
  if (data.length !== texts.length * dimensions || !Array.from(data).every(Number.isFinite)) {
    throw new Error('Embedding model returned an invalid batch');
  }
  const embeddings: Float32Array[] = [];

  for (let i = 0; i < texts.length; i++) {
    const start = i * dimensions;
    const end = start + dimensions;
    embeddings.push(new Float32Array(Array.prototype.slice.call(data, start, end)));
  }

  return embeddings;
};

/**
 * Convert Float32Array to regular number array (for LadybugDB storage)
 */
export const embeddingToArray = (embedding: Float32Array): number[] => {
  return Array.from(embedding);
};

/**
 * Cleanup the embedder (free memory)
 * Call this when done with embeddings
 */
export const disposeEmbedder = async (): Promise<void> => {
  if (embedderInstance) {
    // transformers.js pipelines may have a dispose method
    try {
      if ('dispose' in embedderInstance && typeof embedderInstance.dispose === 'function') {
        await embedderInstance.dispose();
      }
    } catch {
      // Ignore disposal errors
    }
    embedderInstance = null;
    initPromise = null;
    currentDevice = null;
    activeIdentity = null;
    activeConfig = null;
  }
};

async function runInference(input: string | string[]): Promise<{ data: ArrayLike<number> }> {
  const run = async (pipeline: FeatureExtractionPipeline) => {
    const result = await pipeline(input, { pooling: 'mean', normalize: true });
    const count = Array.isArray(input) ? input.length : 1;
    const dimensions = activeConfig?.dimensions ?? DEFAULT_EMBEDDING_CONFIG.dimensions;
    if (
      result.data.length !== count * dimensions ||
      !Array.from(result.data).every(Number.isFinite)
    ) {
      throw new Error('Embedding model returned an invalid batch');
    }
    return result;
  };
  try {
    return await run(getEmbedder());
  } catch (error) {
    if (!currentDevice || currentDevice === 'cpu' || currentDevice === 'wasm' || !activeConfig)
      throw error;
    const config = activeConfig;
    const identity = JSON.stringify([
      config.modelId,
      process.env.ONTOINDEX_EMBEDDING_REVISION ?? '',
      config.dimensions,
    ]);
    if (identity !== activeIdentity)
      throw new Error('Embedding model identity changed before CPU fallback.', { cause: error });
    console.warn(`Embedding ${currentDevice} inference failed; retrying on CPU.`);
    await disposeEmbedder();
    const cpu = await initEmbedder(undefined, config, 'cpu');
    return run(cpu);
  }
}
