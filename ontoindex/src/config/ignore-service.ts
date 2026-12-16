import ignore, { type Ignore } from 'ignore';
import fs from 'fs/promises';
import { constants as fsConstants } from 'fs';
import nodePath from 'path';
import os from 'node:os';
import type { Path } from 'path-scurry';

/** Location of the active global registry relative to this repository. */
export function globalRegistryScope(repoPath: string): string {
  const globalDir = process.env.ONTOINDEX_HOME || nodePath.join(os.homedir(), '.ontoindex');
  const relative = nodePath.relative(nodePath.resolve(repoPath), nodePath.resolve(globalDir));
  if (
    relative === '..' ||
    relative.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relative)
  ) {
    return '../';
  }
  return relative.split(nodePath.sep).join('/') || '.';
}

function isGlobalRegistryPath(scope: string, filePath: string): boolean {
  if (scope === '../') return false;
  const normalized = filePath.replace(/\\/g, '/');
  const parent = scope === '.' ? '' : `${scope}/`;
  const candidate = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const prefix = process.platform === 'win32' ? parent.toLowerCase() : parent;
  if (!candidate.startsWith(prefix)) return false;
  const name = candidate.slice(prefix.length);
  return (
    name === 'registry.json' ||
    name === 'registry.json.lock' ||
    name === 'registry.json.lock.reclaim' ||
    /^registry\.json\.\d+\.\d+\.[a-z0-9]+\.tmp$/.test(name)
  );
}

export type FileScopeReason =
  | 'included-extension'
  | 'builtin-ignore'
  | 'gitignore'
  | 'ontoindexignore'
  | 'unsupported-extension'
  | 'generated'
  | 'missing';

export interface FileScopeExplanation {
  repoPath: string;
  filePath: string;
  included: boolean;
  reason: FileScopeReason;
  matchedPattern?: string;
  source?: '.gitignore' | '.ontoindexignore' | 'builtin' | 'extension';
  suggestedFix?: string;
}

const DEFAULT_IGNORE_LIST = new Set([
  // Version Control
  '.git',
  '.svn',
  '.hg',
  '.bzr',
  '.ontoindex',

  // IDEs & Editors
  '.idea',
  '.vscode',
  '.vs',
  '.eclipse',
  '.settings',
  '.DS_Store',
  'Thumbs.db',

  // Dependencies
  'node_modules',
  'bower_components',
  'jspm_packages',
  'vendor', // PHP/Go
  // 'packages' removed - commonly used for monorepo source code (lerna, pnpm, yarn workspaces)
  'venv',
  '.venv',
  'env',
  '.env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  'site-packages',
  '.tox',
  'eggs',
  '.eggs',
  'lib64',
  'parts',
  'sdist',
  'wheels',

  // Build Outputs
  'dist',
  'build',
  'out',
  'output',
  'bin',
  'obj',
  'target', // Java/Rust
  '.next',
  '.nuxt',
  '.output',
  '.vercel',
  '.netlify',
  '.serverless',
  '_build',
  'public/build',
  '.parcel-cache',
  '.turbo',
  '.svelte-kit',

  // Test & Coverage
  'coverage',
  '.nyc_output',
  'htmlcov',
  '.coverage',
  '__tests__', // Often just test files
  '__mocks__',
  '.jest',

  // Logs & Temp
  'logs',
  'log',
  'tmp',
  'temp',
  'cache',
  '.cache',
  '.tmp',
  '.temp',

  // Generated/Compiled
  '.generated',
  'generated',
  'auto-generated',
  '.terraform',
  '.serverless',

  // Documentation (optional - might want to keep)
  // 'docs',
  // 'documentation',

  // Misc
  '.husky',
  '.github', // GitHub config, not code
  '.circleci',
  '.gitlab',
  'fixtures', // Test fixtures
  'snapshots', // Jest snapshots
  '__snapshots__',
]);

// Some very large repositories vendor generated C/C++ dependency trees under
// project-specific names instead of conventional vendor/third_party folders.
// These dominate parse CPU and usually drown out first-party code signals.
const THIRD_PARTY_GENERATED_DIR_NAMES = new Set([
  'biff12_records',
  'biff12_unions',
  'cximage',
  'freetype_names',
  'libpsd',
  'libxml2',
  'onlyoffice.github.io',
  'sdkjs-plugins',
]);

const THIRD_PARTY_GENERATED_DIR_PATTERNS = [
  /^freetype[-_]\d[\w.-]*$/,
  /^agg[-_]\d[\w.-]*$/,
] as const;

const THIRD_PARTY_GENERATED_PATH_PATTERNS = [
  /(?:^|\/)desktop-sdk\/chromiumbasededitors\/plugins\/ai-agent\/deploy(?:\/|$)/,
] as const;

const IGNORED_EXTENSIONS = new Set([
  // Images
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.bmp',
  '.tiff',
  '.tif',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
  '.xd',

  // Archives
  '.zip',
  '.tar',
  '.gz',
  '.rar',
  '.7z',
  '.bz2',
  '.xz',
  '.tgz',

  // Binary/Compiled
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.a',
  '.lib',
  '.o',
  '.obj',
  '.class',
  '.jar',
  '.war',
  '.ear',
  '.pyc',
  '.pyo',
  '.pyd',
  '.beam', // Erlang
  '.wasm', // WebAssembly - important!
  '.node', // Native Node addons

  // Documents
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',

  // Media
  '.mp4',
  '.mp3',
  '.wav',
  '.mov',
  '.avi',
  '.mkv',
  '.flv',
  '.wmv',
  '.ogg',
  '.webm',
  '.flac',
  '.aac',
  '.m4a',

  // Fonts
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',

  // Databases
  '.db',
  '.sqlite',
  '.sqlite3',
  '.mdb',
  '.accdb',

  // Minified/Bundled files
  '.min.js',
  '.min.css',
  '.bundle.js',
  '.chunk.js',

  // Source maps (debug files, not source)
  '.map',

  // Lock files (handled separately, but also here)
  '.lock',

  // Certificates & Keys (security - don't index!)
  '.pem',
  '.key',
  '.crt',
  '.cer',
  '.p12',
  '.pfx',

  // Data files (often large/binary)
  '.csv',
  '.tsv',
  '.parquet',
  '.avro',
  '.feather',
  '.npy',
  '.npz',
  '.pkl',
  '.pickle',
  '.h5',
  '.hdf5',

  // Misc binary
  '.bin',
  '.dat',
  '.data',
  '.raw',
  '.iso',
  '.img',
  '.dmg',
]);

const INDEXABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.java',
  '.cpp',
  '.cc',
  '.cxx',
  '.c',
  '.h',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.php',
  '.rb',
  '.swift',
  '.kt',
  '.kts',
  '.scala',
  '.m',
  '.mm',
  '.dart',
  '.sol',
  '.vue',
  '.svelte',
  '.astro',
  '.md',
  '.markdown',
  '.mdx',
  '.ipynb',
  '.proto',
  '.graphql',
  '.gql',
]);

const NON_SOURCE_INDEXABLE_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.ipynb']);
const SOURCE_FILE_EXTENSIONS = new Set(
  [...INDEXABLE_EXTENSIONS].filter((extension) => !NON_SOURCE_INDEXABLE_EXTENSIONS.has(extension)),
);

const includeThirdPartyGeneratedCode = (): boolean =>
  process.env.ONTOINDEX_INCLUDE_THIRD_PARTY === '1';

const isThirdPartyGeneratedDirectory = (name: string): boolean => {
  if (includeThirdPartyGeneratedCode()) return false;

  const normalizedName = name.toLowerCase();
  if (THIRD_PARTY_GENERATED_DIR_NAMES.has(normalizedName)) return true;

  return THIRD_PARTY_GENERATED_DIR_PATTERNS.some((pattern) => pattern.test(normalizedName));
};

const isThirdPartyGeneratedPath = (filePath: string): boolean => {
  if (includeThirdPartyGeneratedCode()) return false;

  const normalizedPath = filePath.replace(/\\/g, '/').toLowerCase();
  return THIRD_PARTY_GENERATED_PATH_PATTERNS.some((pattern) => pattern.test(normalizedPath));
};

const shouldIgnoreDirectoryName = (name: string): boolean => {
  return DEFAULT_IGNORE_LIST.has(name) || isThirdPartyGeneratedDirectory(name);
};

// Files to ignore by exact name
const IGNORED_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'Gemfile.lock',
  'poetry.lock',
  'Cargo.lock',
  'go.sum',
  '.gitignore',
  '.ontoindexignore',
  '.gitattributes',
  '.npmrc',
  '.yarnrc',
  '.editorconfig',
  '.prettierrc',
  '.prettierignore',
  '.eslintignore',
  '.dockerignore',
  'Thumbs.db',
  '.DS_Store',
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'CHANGELOG.md',
  'CHANGELOG',
  'CONTRIBUTING.md',
  'CODE_OF_CONDUCT.md',
  'SECURITY.md',
  '.env',
  '.env.local',
  '.env.development',
  '.env.production',
  '.env.test',
  '.env.example',
]);

export interface BuiltinIgnoreOptions {
  /** Exact source files opted into the otherwise ignored repository-root `bin/` directory. */
  includedBinSourcePaths?: ReadonlySet<string>;
}

export const shouldIgnorePath = (filePath: string, options?: BuiltinIgnoreOptions): boolean => {
  const normalizedPath = filePath.replace(/\\/g, '/');
  return explainBuiltinPathScope(
    normalizedPath,
    options?.includedBinSourcePaths?.has(normalizedPath) ?? false,
  ).ignored;
};

const explainBuiltinPathScope = (
  normalizedPath: string,
  includeRootBinFile = false,
): { ignored: boolean; reason?: FileScopeReason; matchedPattern?: string; source?: 'builtin' } => {
  const parts = normalizedPath.split('/');
  const fileName = parts[parts.length - 1] ?? '';
  const fileNameLower = fileName.toLowerCase();

  // Check if any path segment is in ignore list
  for (const [index, part] of parts.entries()) {
    if (shouldIgnoreDirectoryName(part)) {
      if (includeRootBinFile && index === 0 && part === 'bin') continue;
      return { ignored: true, reason: 'builtin-ignore', matchedPattern: part, source: 'builtin' };
    }
  }

  if (isThirdPartyGeneratedPath(normalizedPath)) {
    return {
      ignored: true,
      reason: 'generated',
      matchedPattern: 'third-party-generated-path',
      source: 'builtin',
    };
  }

  // Check exact filename matches
  if (IGNORED_FILES.has(fileName) || IGNORED_FILES.has(fileNameLower)) {
    return {
      ignored: true,
      reason: 'builtin-ignore',
      matchedPattern: fileName,
      source: 'builtin',
    };
  }

  // Check extension
  const lastDotIndex = fileNameLower.lastIndexOf('.');
  if (lastDotIndex !== -1) {
    const ext = fileNameLower.substring(lastDotIndex);
    if (IGNORED_EXTENSIONS.has(ext)) {
      return { ignored: true, reason: 'builtin-ignore', matchedPattern: ext, source: 'builtin' };
    }

    // Handle compound extensions like .min.js, .bundle.js
    const secondLastDot = fileNameLower.lastIndexOf('.', lastDotIndex - 1);
    if (secondLastDot !== -1) {
      const compoundExt = fileNameLower.substring(secondLastDot);
      if (IGNORED_EXTENSIONS.has(compoundExt)) {
        return {
          ignored: true,
          reason: 'builtin-ignore',
          matchedPattern: compoundExt,
          source: 'builtin',
        };
      }
    }
  }

  // Ignore hidden files (starting with .)
  if (fileName.startsWith('.') && fileName !== '.') {
    // But allow some important config files
    const allowedDotFiles = ['.env', '.gitignore']; // Already in IGNORED_FILES, so this is redundant
    // Actually, let's NOT ignore all dot files - many are important configs
    // Just rely on the explicit lists above
  }

  // Ignore files that look like generated/bundled code
  if (
    fileNameLower.includes('.bundle.') ||
    fileNameLower.includes('.chunk.') ||
    fileNameLower.includes('.generated.') ||
    fileNameLower.endsWith('_pack.js') ||
    fileNameLower.endsWith('.d.ts')
  ) {
    // TypeScript declaration files
    return {
      ignored: true,
      reason: 'generated',
      matchedPattern: fileName,
      source: 'builtin',
    };
  }

  return { ignored: false };
};

/** Check if a directory name is in the hardcoded ignore list */
export const isHardcodedIgnoredDirectory = (name: string): boolean => {
  return shouldIgnoreDirectoryName(name);
};

/**
 * Load .gitignore and .ontoindexignore rules from the repo root.
 * Returns an `ignore` instance with all patterns, or null if no files found.
 */
interface IgnoreOptions {
  readFile?: (relativePath: string, maxBytes?: number) => Promise<Buffer>;
  /** Skip .gitignore parsing, only read .ontoindexignore. Defaults to ONTOINDEX_NO_GITIGNORE env var. */
  noGitignore?: boolean;
}

/**
 * Read an ignore file without ever blocking: O_NONBLOCK makes open() on a FIFO return at once,
 * and only regular files are read. Symlinks are still followed, as before.
 */
const readIgnoreFile = async (filePath: string): Promise<string> => {
  const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) {
      throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' });
    }
    return await handle.readFile('utf-8');
  } finally {
    await handle.close();
  }
};

export const loadIgnoreRules = async (
  repoPath: string,
  options?: IgnoreOptions,
): Promise<Ignore | null> => {
  return (await loadIgnorePolicy(repoPath, options)).ignoreRules;
};

export interface LoadedIgnorePolicy {
  ignoreRules: Ignore | null;
  includedBinSourcePaths: ReadonlySet<string>;
}

export const loadIgnorePolicy = async (
  repoPath: string,
  options?: IgnoreOptions,
): Promise<LoadedIgnorePolicy> => {
  const ig = ignore();
  let hasRules = false;
  let includedBinSourcePaths: ReadonlySet<string> = new Set();

  // Allow users to bypass .gitignore parsing (e.g. when .gitignore accidentally excludes source files)
  const skipGitignore = options?.noGitignore ?? !!process.env.ONTOINDEX_NO_GITIGNORE;
  const filenames = skipGitignore ? ['.ontoindexignore'] : ['.gitignore', '.ontoindexignore'];

  for (const filename of filenames) {
    try {
      const content = options?.readFile
        ? (await options.readFile(filename)).toString('utf8')
        : await readIgnoreFile(nodePath.join(repoPath, filename));
      ig.add(content);
      if (filename === '.ontoindexignore') {
        includedBinSourcePaths = parseIncludedBinSourcePaths(content);
      }
      hasRules = true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        if (options?.readFile) throw err;
        console.warn(`  Warning: could not read ${filename}: ${(err as Error).message}`);
      }
    }
  }

  return { ignoreRules: hasRules ? ig : null, includedBinSourcePaths };
};

/**
 * Read exact source-file opt-ins from `.ontoindexignore` for the otherwise ignored
 * repository-root `bin/` directory. The explicit `!bin/` rule enables traversal;
 * only exact `!bin/path/to/source.py` rules opt files in. Patterns, data files, and
 * paths hidden by other built-in rules do not become exceptions.
 */
export const loadIncludedBinSourcePaths = async (
  repoPath: string,
  options?: IgnoreOptions,
): Promise<ReadonlySet<string>> => {
  try {
    const content = options?.readFile
      ? (await options.readFile('.ontoindexignore')).toString('utf8')
      : await readIgnoreFile(nodePath.join(repoPath, '.ontoindexignore'));
    return parseIncludedBinSourcePaths(content);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return new Set();
    if (options?.readFile) throw err;
    console.warn(`  Warning: could not read .ontoindexignore: ${(err as Error).message}`);
    return new Set();
  }
};

const parseIncludedBinSourcePaths = (content: string): ReadonlySet<string> => {
  const lines = content.split(/\r?\n/).map((line) => line.trim());
  if (!lines.includes('!bin/')) return new Set();

  const included = new Set<string>();
  for (const line of lines) {
    if (!line.startsWith('!bin/') || line === '!bin/') continue;
    const relativePath = line.slice(1);
    const sourcePath = relativePath.slice('bin/'.length);
    if (
      relativePath.includes('\\') ||
      nodePath.posix.normalize(relativePath) !== relativePath ||
      sourcePath.split('/').some((part) => !part || part === '.' || part === '..') ||
      /[*?\[\]#]/.test(relativePath) ||
      !SOURCE_FILE_EXTENSIONS.has(extensionOf(sourcePath)) ||
      explainBuiltinPathScope(sourcePath).ignored
    ) {
      continue;
    }
    included.add(relativePath);
  }
  return included;
};

const loadNamedIgnoreRules = async (
  repoPath: string,
  options?: IgnoreOptions,
): Promise<Array<{ source: '.gitignore' | '.ontoindexignore'; ignore: Ignore }>> => {
  const skipGitignore = options?.noGitignore ?? !!process.env.ONTOINDEX_NO_GITIGNORE;
  const filenames = skipGitignore ? ['.ontoindexignore'] : ['.gitignore', '.ontoindexignore'];
  const rules: Array<{ source: '.gitignore' | '.ontoindexignore'; ignore: Ignore }> = [];

  for (const filename of filenames) {
    try {
      const content = await readIgnoreFile(nodePath.join(repoPath, filename));
      const ig = ignore().add(content);
      rules.push({ source: filename as '.gitignore' | '.ontoindexignore', ignore: ig });
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        console.warn(`  Warning: could not read ${filename}: ${(err as Error).message}`);
      }
    }
  }

  return rules;
};

const extensionOf = (filePath: string): string => {
  const fileName = nodePath.basename(filePath).toLowerCase();
  if (fileName.endsWith('.d.ts')) return '.d.ts';
  return nodePath.extname(fileName);
};

export const explainPathScope = async (
  repoPath: string,
  filePath: string,
  options?: IgnoreOptions,
): Promise<FileScopeExplanation> => {
  const absolutePath = nodePath.isAbsolute(filePath) ? filePath : nodePath.join(repoPath, filePath);
  const relativePath = nodePath
    .relative(repoPath, absolutePath)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');

  try {
    await fs.stat(absolutePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        repoPath,
        filePath: relativePath || filePath,
        included: false,
        reason: 'missing',
        suggestedFix: 'check the path and run from the repository root',
      };
    }
    throw err;
  }

  if (isGlobalRegistryPath(globalRegistryScope(repoPath), relativePath)) {
    return {
      repoPath,
      filePath: relativePath,
      included: false,
      reason: 'builtin-ignore',
      matchedPattern: 'global-ontoindex-registry',
      source: 'builtin',
    };
  }
  const { ignoreRules, includedBinSourcePaths } = await loadIgnorePolicy(repoPath, options);
  const builtin = explainBuiltinPathScope(relativePath, includedBinSourcePaths.has(relativePath));
  if (builtin.ignored) {
    return {
      repoPath,
      filePath: relativePath,
      included: false,
      reason: builtin.reason ?? 'builtin-ignore',
      matchedPattern: builtin.matchedPattern,
      source: builtin.source,
      suggestedFix:
        'remove or narrow the built-in/generated ignore source if this file is required',
    };
  }

  if (includedBinSourcePaths.has(relativePath)) {
    if (ignoreRules?.ignores(relativePath)) {
      return {
        repoPath,
        filePath: relativePath,
        included: false,
        reason: 'ontoindexignore',
        matchedPattern: relativePath,
        source: '.ontoindexignore',
        suggestedFix: 'adjust .ontoindexignore if this file should be indexed',
      };
    }
  } else {
    const namedRules = await loadNamedIgnoreRules(repoPath, options);
    for (const rule of namedRules) {
      if (rule.ignore.ignores(relativePath)) {
        return {
          repoPath,
          filePath: relativePath,
          included: false,
          reason: rule.source === '.gitignore' ? 'gitignore' : 'ontoindexignore',
          matchedPattern: relativePath,
          source: rule.source,
          suggestedFix: `adjust ${rule.source} if this file should be indexed`,
        };
      }
    }
  }

  const ext = extensionOf(relativePath);
  if (!ext || !INDEXABLE_EXTENSIONS.has(ext)) {
    return {
      repoPath,
      filePath: relativePath,
      included: false,
      reason: 'unsupported-extension',
      source: 'extension',
      suggestedFix: 'add a supported source extension if this file should be indexed',
    };
  }

  return {
    repoPath,
    filePath: relativePath,
    included: true,
    reason: 'included-extension',
    matchedPattern: ext,
    source: 'extension',
  };
};

/**
 * Create a glob-compatible ignore filter combining:
 * - .gitignore / .ontoindexignore patterns (via `ignore` package)
 * - Hardcoded DEFAULT_IGNORE_LIST, IGNORED_EXTENSIONS, IGNORED_FILES
 *
 * Returns an IgnoreLike object for glob's `ignore` option,
 * enabling directory-level pruning during traversal.
 */
export const ROOT_DOCUMENT_INCLUDE_ALLOWLIST: readonly string[] = Object.freeze([
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'CODE_OF_CONDUCT.md',
  'LICENSE.md',
]);

export const createIgnoreFilter = async (
  repoPath: string,
  options?: IgnoreOptions & { includeFiles?: readonly string[] },
) => {
  const { ignoreRules: ig, includedBinSourcePaths } = await loadIgnorePolicy(repoPath, options);
  const registryScope = globalRegistryScope(repoPath);
  const includedBinDirectories = new Set<string>();
  for (const filePath of includedBinSourcePaths) {
    const parts = filePath.split('/');
    for (let index = 1; index < parts.length; index++) {
      includedBinDirectories.add(parts.slice(0, index).join('/'));
    }
  }
  const includeFiles = new Set(
    (options?.includeFiles ?? []).filter((name) => ROOT_DOCUMENT_INCLUDE_ALLOWLIST.includes(name)),
  );

  return {
    ignored(p: Path): boolean {
      // path-scurry's Path.relative() returns POSIX paths on all platforms,
      // which is what the `ignore` package expects. No explicit normalization needed.
      const rel = p.relative();
      if (!rel) return false;
      if (isGlobalRegistryPath(registryScope, rel)) return true;
      // Check .gitignore / .ontoindexignore patterns
      if (ig && ig.ignores(rel)) return true;
      if (includedBinDirectories.has(rel) && p.isDirectory()) return false;
      if (!rel.includes('/') && includeFiles.has(rel) && p.isFile()) return false;
      // Fall back to hardcoded rules
      return shouldIgnorePath(rel, { includedBinSourcePaths });
    },
    childrenIgnored(p: Path): boolean {
      // Fast path: check directory name against hardcoded list. The walker
      // enables dot-directory traversal so docs folders like `.memory-bank/`
      // can be indexed; operational dot-dirs must stay listed here.
      const rel = p.relative();
      const includedBinDirectory = includedBinDirectories.has(rel);
      if (shouldIgnoreDirectoryName(p.name) && !(rel === 'bin' && includedBinDirectory))
        return true;
      if (rel.startsWith('bin/') && !includedBinDirectory) return true;
      if (isThirdPartyGeneratedPath(rel)) return true;
      // Check against .gitignore / .ontoindexignore patterns.
      // Since childrenIgnored is only called for directories, always test with
      // a trailing slash. This ensures directory-only negation patterns (e.g.
      // `!iOS/`) are applied correctly — without the slash, `ig.ignores('iOS')`
      // treats the path as a file and misses the negation.
      // Bare-name patterns (e.g. `local`) still match `local/` per gitignore spec:
      // the `ignore` package normalizes `dir` and `dir/` to match directories.
      // See: https://github.com/kaelzhang/node-ignore#2-filenames-and-dirnames
      if (ig) {
        if (rel && ig.ignores(rel + '/')) return true;
      }
      return false;
    },
  };
};
