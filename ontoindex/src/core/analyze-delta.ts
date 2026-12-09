import fs from 'node:fs/promises';
import path from 'node:path';
import { type Dirent, type Stats } from 'node:fs';
import {
  loadOntoIndexNativeModule,
  openRootedFile,
  type NativeRootedDirectory,
} from '../native/module.js';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { globStream } from 'glob';
import { ANALYSIS_MANIFEST_PATTERNS } from '../analysis-packs/catalog.js';
import { execFileText } from './process/exec-file.js';
import {
  createIgnoreFilter,
  loadIgnorePolicy,
  shouldIgnorePath,
} from '../config/ignore-service.js';
import { getCurrentCommit } from '../storage/git.js';
import { getStoragePaths, loadMeta, readActiveGenerationMeta } from '../storage/repo-manager.js';
import { workspaceParserIdentity } from './tree-sitter/parser-identity.js';
import { removeCaptureOwner, sweepDeadCaptures, writeCaptureOwner } from './capture-owner.js';
import {
  computeSourceManifest,
  workspaceIgnorePolicyDigest,
  workspaceConfigurationDigest,
  manifestsMatch,
  sourceManifestDigest,
  type CapturedSourceEntry,
  type IndexSourceManifest,
} from './indexing/source-manifest.js';

const GIT_TIMEOUT_MS = 5_000;

const SOURCE_FILE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.cts',
  '.mts',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.swift',
  '.cs',
  '.php',
  '.rb',
  '.dart',
  '.lua',
  '.sh',
  '.sql',
]);

const IMPORT_EXPORT_PATTERN = /(^|\n)\s*(?:import|export)\s+(?:type\s+)?/m;
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(/m;

interface NameStatusEntry {
  status: string;
  paths: string[];
}

export interface ExperimentalFileDeltaPlan {
  baselineCommit: string | null;
  currentCommit: string | null;
  changedFiles: string[];
  boundedIncludePaths: string[];
  safeToBound: boolean;
  forceFullAnalyze: boolean;
  unsafeReasons: string[];
  report: string;
}

function isSourceFilePath(filePath: string): boolean {
  return SOURCE_FILE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function formatChangedFiles(changedFiles: readonly string[], limit = 5): string {
  if (changedFiles.length === 0) return 'none';
  const visible = changedFiles.slice(0, limit);
  const suffix =
    changedFiles.length > visible.length ? `, +${changedFiles.length - visible.length} more` : '';
  return `${visible.join(', ')}${suffix}`;
}

function parseNameStatus(output: string): NameStatusEntry[] {
  const entries: NameStatusEntry[] = [];

  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('\t');
    const status = parts[0] ?? '';
    const paths = parts.slice(1).filter(Boolean);
    if (status.length === 0 || paths.length === 0) continue;
    entries.push({ status, paths });
  }

  return entries;
}

function parsePorcelainChangedFiles(output: string): string[] {
  const files: string[] = [];

  for (const line of output.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    const rawPath = trimmed.slice(3);
    const pathText = rawPath.includes(' -> ') ? rawPath.split(' -> ').at(-1) || rawPath : rawPath;
    files.push(pathText);
  }

  return [...new Set(files)].sort();
}

async function readFileMaybe(repoPath: string, relativePath: string): Promise<string | null> {
  try {
    return await fs.readFile(path.join(repoPath, relativePath), 'utf8');
  } catch {
    return null;
  }
}

async function inspectCommittedDiff(
  repoPath: string,
  baselineCommit: string,
  currentCommit: string,
): Promise<{
  changedFiles: string[];
  boundedIncludePaths: string[];
  unsafeReasons: string[];
}> {
  const unsafeReasons: string[] = [];
  const changedFiles = new Set<string>();
  const boundedIncludePaths = new Set<string>();

  let diffOutput = '';
  try {
    diffOutput = await execFileText(
      'git',
      [
        'diff',
        '--name-status',
        '--find-renames',
        '--find-copies',
        `${baselineCommit}..${currentCommit}`,
      ],
      { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: null },
    );
  } catch (error) {
    unsafeReasons.push(
      `unable to read git diff: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { changedFiles: [], boundedIncludePaths: [], unsafeReasons };
  }

  for (const entry of parseNameStatus(diffOutput)) {
    const status = entry.status;
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const primaryPath = entry.paths.at(-1) ?? entry.paths[0];
    const secondaryPath = entry.paths[0];

    if (secondaryPath) {
      changedFiles.add(secondaryPath);
    }
    if (primaryPath) {
      changedFiles.add(primaryPath);
    }

    if (status.startsWith('D')) {
      unsafeReasons.push(`deleted file: ${secondaryPath ?? primaryPath ?? '(unknown)'}`);
      continue;
    }
    if (isRenameOrCopy) {
      unsafeReasons.push(
        `renamed/copied file: ${secondaryPath ?? '(unknown)'} -> ${primaryPath ?? '(unknown)'}`,
      );
      continue;
    }
    if (!['A', 'M', 'T'].includes(status[0] ?? '')) {
      unsafeReasons.push(`unsupported diff status ${status} for ${primaryPath ?? '(unknown)'}`);
      continue;
    }

    if (!primaryPath || !isSourceFilePath(primaryPath)) {
      continue;
    }

    const content = await readFileMaybe(repoPath, primaryPath);
    if (content === null) {
      unsafeReasons.push(`changed source file could not be read: ${primaryPath}`);
      continue;
    }

    if (IMPORT_EXPORT_PATTERN.test(content) || DYNAMIC_IMPORT_PATTERN.test(content)) {
      unsafeReasons.push(`imports/exports detected in ${primaryPath}`);
      continue;
    }

    boundedIncludePaths.add(primaryPath);
  }

  return {
    changedFiles: [...changedFiles].sort(),
    boundedIncludePaths: [...boundedIncludePaths].sort(),
    unsafeReasons,
  };
}

export async function planExperimentalFileDeltaRefresh(
  repoPath: string,
): Promise<ExperimentalFileDeltaPlan> {
  const { storagePath } = getStoragePaths(repoPath);
  const meta = await loadMeta(storagePath);
  const baselineCommit = meta?.lastCommit?.trim() || null;
  const currentCommit = getCurrentCommit(repoPath) || null;
  const unsafeReasons: string[] = [];
  let changedFiles: string[] = [];
  let boundedIncludePaths: string[] = [];
  let forceFullAnalyze = false;

  if (!baselineCommit) {
    unsafeReasons.push('no previous analyze baseline is available');
  }
  if (!currentCommit) {
    unsafeReasons.push('repository does not have a readable HEAD commit');
  }

  let dirtyFiles: string[] = [];
  try {
    const statusOutput = await execFileText(
      'git',
      ['status', '--porcelain=v1', '--untracked-files=all'],
      { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: null },
    );
    dirtyFiles = parsePorcelainChangedFiles(statusOutput);
    if (dirtyFiles.length > 0) {
      unsafeReasons.push('working tree has uncommitted or untracked changes');
      forceFullAnalyze = true;
      changedFiles = dirtyFiles;
    }
  } catch (error) {
    unsafeReasons.push(
      `unable to inspect git status: ${error instanceof Error ? error.message : String(error)}`,
    );
    forceFullAnalyze = true;
  }

  if (
    dirtyFiles.length === 0 &&
    baselineCommit &&
    currentCommit &&
    baselineCommit !== currentCommit
  ) {
    const diffResult = await inspectCommittedDiff(repoPath, baselineCommit, currentCommit);
    changedFiles = diffResult.changedFiles;
    boundedIncludePaths = diffResult.boundedIncludePaths;
    unsafeReasons.push(...diffResult.unsafeReasons);
  }

  const uniqueUnsafeReasons = [...new Set(unsafeReasons)];
  const safeToBound =
    uniqueUnsafeReasons.length === 0 && changedFiles.length > 0 && boundedIncludePaths.length > 0;

  const report = safeToBound
    ? `Experimental file-delta refresh can use bounded symbols-only analysis over ${boundedIncludePaths.length} changed file(s): ${formatChangedFiles(boundedIncludePaths)}. Graph coverage is partial.`
    : uniqueUnsafeReasons.length > 0
      ? `Experimental file-delta refresh is unsafe; falling back to full analyze. Reasons: ${uniqueUnsafeReasons.join('; ')}. Changed files: ${formatChangedFiles(changedFiles)}.`
      : `Experimental file-delta refresh found no eligible changed source files; falling back to full analyze. Changed files: ${formatChangedFiles(changedFiles)}.`;

  return {
    baselineCommit,
    currentCommit,
    changedFiles,
    boundedIncludePaths: safeToBound ? boundedIncludePaths : [],
    safeToBound,
    forceFullAnalyze,
    unsafeReasons: uniqueUnsafeReasons,
    report,
  };
}

export interface DirtyOverlayPlan {
  includePaths: string[];
  uncoveredPaths: string[];
  allDirtyPaths: string[];
  tombstones: string[];
  tooMany: boolean;
  skipped: string[];
  /**
   * Dirty resolver-configuration files (tsconfig, package manifests, ignore files). Kept apart
   * from `allDirtyPaths`, which stays source-only: only the working-tree graph route consumes it.
   */
  configPaths: string[];
}

function decodePorcelainPath(value: string): string {
  if (!value.startsWith('"')) return value;

  const bytes: number[] = [];
  for (let index = 1; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === '"') break;
    if (char !== '\\') {
      bytes.push(...Buffer.from(char));
      continue;
    }

    const escaped = value[++index];
    const namedEscapes: Record<string, number> = {
      a: 0x07,
      b: 0x08,
      t: 0x09,
      n: 0x0a,
      v: 0x0b,
      f: 0x0c,
      r: 0x0d,
      '\\': 0x5c,
      '"': 0x22,
    };
    if (escaped && escaped in namedEscapes) {
      bytes.push(namedEscapes[escaped]!);
    } else if (escaped && /[0-7]/.test(escaped)) {
      let octal = escaped;
      while (octal.length < 3 && /[0-7]/.test(value[index + 1] ?? '')) {
        octal += value[++index];
      }
      bytes.push(Number.parseInt(octal, 8));
    } else if (escaped) {
      bytes.push(...Buffer.from(escaped));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDirtyOverlayStatus(output: string): Array<{ status: string; paths: string[] }> {
  const entries: Array<{ status: string; paths: string[] }> = [];
  for (const line of output.split('\n')) {
    if (!line || line.length < 4) continue;
    const status = line.slice(0, 2);
    const rawPath = line.slice(3);
    let renameSeparator = -1;
    let quoted = false;
    let escaped = false;
    for (let index = 0; index < rawPath.length - 3; index += 1) {
      const char = rawPath[index]!;
      if (escaped) {
        escaped = false;
      } else if (quoted && char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (!quoted && rawPath.startsWith(' -> ', index)) {
        renameSeparator = index;
        break;
      }
    }

    const paths =
      renameSeparator < 0
        ? [decodePorcelainPath(rawPath)]
        : [
            decodePorcelainPath(rawPath.slice(0, renameSeparator)),
            decodePorcelainPath(rawPath.slice(renameSeparator + 4)),
          ];
    entries.push({ status, paths });
  }
  return entries;
}

interface TrackedIndexEntry {
  path: string;
  mode: string;
  assumeUnchanged: boolean;
  skipWorktree: boolean;
}

async function readIndexEntries(repoPath: string): Promise<TrackedIndexEntry[]> {
  const output = await execFileText('git', ['ls-files', '-s', '-v', '-z'], {
    cwd: repoPath,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: null,
  });
  const entries: TrackedIndexEntry[] = [];
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('\t');
    // Unmerged paths repeat once per conflict stage; keep the first entry only.
    if (entries.at(-1)?.path === entry.slice(separator + 1)) continue;
    entries.push({
      path: entry.slice(separator + 1),
      mode: entry.slice(2, 8),
      assumeUnchanged: /^[a-z] /.test(entry),
      skipWorktree: entry[0]?.toUpperCase() === 'S',
    });
  }
  return entries;
}

// Git hides both flags, but only skip-worktree permits an absent sparse file.
async function hiddenIndexPaths(
  repoPath: string,
  entries?: readonly TrackedIndexEntry[],
): Promise<Array<{ path: string; present: boolean }>> {
  const paths: Array<{ path: string; present: boolean }> = [];
  for (const entry of entries ?? (await readIndexEntries(repoPath))) {
    if (!entry.assumeUnchanged && !entry.skipWorktree) continue;
    const filePath = entry.path;
    try {
      await fs.lstat(path.join(repoPath, filePath));
      paths.push({ path: filePath, present: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!entry.skipWorktree) paths.push({ path: filePath, present: false });
    }
  }
  return paths;
}

function isConsumedIgnoreControl(filePath: string): boolean {
  return (
    filePath === '.ontoindexignore' ||
    (filePath === '.gitignore' && !process.env.ONTOINDEX_NO_GITIGNORE)
  );
}

async function untrackedIgnoreControls(
  repoPath: string,
  entries: readonly TrackedIndexEntry[],
): Promise<string[]> {
  const tracked = new Set(entries.map((entry) => entry.path));
  const paths: string[] = [];
  for (const filePath of ['.ontoindexignore', '.gitignore']) {
    if (!isConsumedIgnoreControl(filePath) || tracked.has(filePath)) continue;
    try {
      await fs.lstat(path.join(repoPath, filePath));
      paths.push(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return paths;
}

async function untrackedIncludedBinSources(
  repoPath: string,
  entries: readonly TrackedIndexEntry[],
  includedPaths: ReadonlySet<string>,
): Promise<string[]> {
  const tracked = new Set(entries.map((entry) => entry.path));
  const paths: string[] = [];
  for (const filePath of includedPaths) {
    if (tracked.has(filePath)) continue;
    try {
      const stat = await fs.lstat(path.join(repoPath, filePath));
      if (stat.isFile()) paths.push(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return paths;
}

export async function workingTreeMatchesHead(
  repoPath: string,
): Promise<{ clean: boolean; changedPathCount: number; changedPaths: string[] }> {
  const { ignoreRules, includedBinSourcePaths } = await loadIgnorePolicy(repoPath);
  const statusOutput = await execFileText(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: null },
  );
  const changedPaths = new Set<string>();
  for (const { paths } of parseDirtyOverlayStatus(statusOutput)) {
    for (const filePath of paths) {
      if (
        filePath &&
        (isConsumedIgnoreControl(filePath) ||
          (!shouldIgnorePath(filePath, { includedBinSourcePaths }) &&
            !ignoreRules?.ignores(filePath)))
      ) {
        changedPaths.add(filePath);
      }
    }
  }
  const entries = await readIndexEntries(repoPath);
  for (const { path: filePath } of await hiddenIndexPaths(repoPath, entries)) {
    if (
      isConsumedIgnoreControl(filePath) ||
      (!shouldIgnorePath(filePath, { includedBinSourcePaths }) && !ignoreRules?.ignores(filePath))
    ) {
      changedPaths.add(filePath);
    }
  }
  for (const filePath of await untrackedIgnoreControls(repoPath, entries)) {
    changedPaths.add(filePath);
  }
  for (const filePath of await untrackedIncludedBinSources(
    repoPath,
    entries,
    includedBinSourcePaths,
  )) {
    if (!ignoreRules?.ignores(filePath)) changedPaths.add(filePath);
  }
  return {
    clean: changedPaths.size === 0,
    changedPathCount: changedPaths.size,
    changedPaths: [...changedPaths].sort(),
  };
}

async function dirtyConfigurationSymlinks(
  repoPath: string,
  dirtyPaths: ReadonlySet<string>,
  entries: readonly TrackedIndexEntry[],
): Promise<string[]> {
  const targets = dirtyPaths;
  if (targets.size === 0) return [];
  let root: string | undefined;
  const matches: string[] = [];
  for (const entry of entries) {
    if (entry.mode !== '120000') continue;
    const linkPath = entry.path;
    // Hidden entries absent from both status and the presence scan are sparse omissions.
    if (entry.skipWorktree && !targets.has(linkPath)) continue;
    const name = path.posix.basename(linkPath);
    if (!CAPTURE_CONFIGURATION.test(name) || ['.gitignore', '.ontoindexignore'].includes(name))
      continue;
    root ??= await fs.realpath(repoPath);
    const dependencies = new Set<string>();
    const pending = linkPath.split('/');
    const resolved: string[] = [];
    let hops = 0;
    let unresolved = false;
    try {
      while (pending.length > 0) {
        const component = pending.shift()!;
        if (!component || component === '.') continue;
        if (component === '..') {
          if (resolved.length > 0) {
            resolved.pop();
            continue;
          }
          unresolved = true;
          break;
        }
        const filePath = [...resolved, component].join('/');
        dependencies.add(filePath);
        const current = path.join(root, filePath);
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) {
          if (++hops > 40) {
            unresolved = true;
            break;
          }
          let target = await fs.readlink(current);
          if (path.isAbsolute(target)) {
            const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
            if (target !== root && !target.startsWith(rootPrefix)) {
              unresolved = true;
              break;
            }
            target = target.slice(root.length);
            resolved.length = 0;
          }
          // Expand before consuming '..': its parent is the resolved target directory.
          pending.unshift(...target.split(path.sep));
        } else {
          if (pending.length > 0 && !stat.isDirectory()) {
            unresolved = true;
            break;
          }
          resolved.push(component);
        }
      }
    } catch {
      unresolved = true;
    }
    if (
      unresolved ||
      [...dependencies].some((filePath) => filePath !== linkPath && targets.has(filePath))
    )
      matches.push(linkPath);
  }
  return matches;
}

export async function planDirtyOverlay(repoPath: string): Promise<DirtyOverlayPlan> {
  const includePaths = new Set<string>();
  const tombstones = new Set<string>();
  const skipped = new Set<string>();
  const { ignoreRules, includedBinSourcePaths } = await loadIgnorePolicy(repoPath);
  const isIgnored = (filePath: string): boolean =>
    shouldIgnorePath(filePath, { includedBinSourcePaths }) ||
    (ignoreRules?.ignores(filePath) ?? false);
  const isEligibleSource = (filePath: string): boolean =>
    isSourceFilePath(filePath) || includedBinSourcePaths.has(filePath);

  const statusOutput = await execFileText(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, maxBuffer: null },
  );

  for (const { status, paths } of parseDirtyOverlayStatus(statusOutput)) {
    const [oldPath, newPath] = paths;
    if (!oldPath) continue;

    if (paths.length > 1) {
      if (!isEligibleSource(oldPath) || isIgnored(oldPath)) skipped.add(oldPath);
      else tombstones.add(oldPath);
      if (newPath && isEligibleSource(newPath) && !isIgnored(newPath)) {
        includePaths.add(newPath);
      } else if (newPath) {
        skipped.add(newPath);
      }
      continue;
    }

    if (!isEligibleSource(oldPath) || isIgnored(oldPath)) {
      skipped.add(oldPath);
    } else if (status.includes('D')) {
      tombstones.add(oldPath);
    } else if (
      status.includes('M') ||
      status.includes('A') ||
      status.includes('?') ||
      status.includes('T') ||
      status.includes('U')
    ) {
      includePaths.add(oldPath);
    } else {
      skipped.add(oldPath);
    }
  }

  const entries = await readIndexEntries(repoPath);
  for (const filePath of await untrackedIncludedBinSources(
    repoPath,
    entries,
    includedBinSourcePaths,
  )) {
    if (!isIgnored(filePath)) includePaths.add(filePath);
  }
  const hidden = await hiddenIndexPaths(repoPath, entries);
  const hiddenPaths = hidden.map((entry) => entry.path);
  for (const { path: filePath, present } of hidden) {
    if (isEligibleSource(filePath) && !isIgnored(filePath)) {
      if (present) includePaths.add(filePath);
      else tombstones.add(filePath);
    }
  }

  const dirtyPaths = new Set([...skipped, ...includePaths, ...tombstones, ...hiddenPaths]);
  for (const linkPath of await dirtyConfigurationSymlinks(repoPath, dirtyPaths, entries)) {
    skipped.add(linkPath);
  }

  const allDirtyPaths = [...new Set([...includePaths, ...tombstones])].sort();
  const tooMany = false; // Retained output field for compatibility; there is no count cap.
  const plannedIncludePaths = [...includePaths].sort();
  const configPaths = [
    ...new Set([...skipped, ...hiddenPaths, ...(await untrackedIgnoreControls(repoPath, entries))]),
  ]
    .filter((filePath) => {
      const name = path.posix.basename(filePath);
      if (name === '.gitignore' || name === '.ontoindexignore') {
        return isConsumedIgnoreControl(filePath);
      }
      return CAPTURE_CONFIGURATION.test(name) && !isIgnored(filePath);
    })
    .sort();
  return {
    includePaths: plannedIncludePaths,
    uncoveredPaths: [],
    allDirtyPaths,
    tombstones: [...tombstones].sort(),
    tooMany,
    skipped: [...skipped].sort(),
    configPaths,
  };
}

export type WorkspaceInputCaptureCode =
  | 'cancelled'
  | 'timeout'
  | 'changed-input'
  | 'limit'
  | 'unsupported';

export class WorkspaceInputCaptureError extends Error {
  constructor(
    readonly code: WorkspaceInputCaptureCode,
    message: string,
    readonly refusal?: { path: string; kind: 'symlink' | 'non-regular' },
  ) {
    super(message);
    this.name = 'WorkspaceInputCaptureError';
  }
}

export interface WorkspaceInputCaptureOptions {
  signal?: AbortSignal;
  /** Absolute performance.now() deadline, capped at 60 seconds from admission. */
  deadline?: number;
  parserIdentity?: string;
  /** Restrict captured source to these repo-relative files; configuration files are always captured. */
  includePaths?: readonly string[];
  /** @deprecated Ignored for source compatibility; captures have no count cap. */
  maxFiles?: number;
  /** @deprecated Ignored for source compatibility; captures have no byte cap. */
  maxTotalBytes?: number;
  hooks?: {
    beforeRead?: (relativePath: string, attempt: number) => void | Promise<void>;
    afterCopy?: (context: { attempt: number; captureRoot: string }) => void | Promise<void>;
    beforeVerify?: (context: { attempt: number; captureRoot: string }) => void | Promise<void>;
  };
}

export interface WorkspaceInputCapture {
  canonicalRepoPath: string;
  captureRoot: string;
  manifest: IndexSourceManifest;
  manifestDigest: string;
  baseGenerationId: string | null;
  baseCommit: string | null;
  head: string | null;
  parserIdentity: string;
  configurationDigest: string;
  capturedPaths: string[];
  tombstones: string[];
  totalBytes: number;
  dispose(): Promise<void>;
}

export const CAPTURE_CONFIGURATION =
  /^(?:\.gitignore|\.ontoindexignore|(?:ts|js)config(?:\.[^.]+)*\.json|package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-workspace\.yaml|go\.(?:mod|sum|work)|composer\.(?:json|lock)|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.(?:cfg|py)|compile_commands\.json|CMakeLists\.txt|Package\.swift|.*\.csproj)$/;

function captureInputPath(root: string, relativePath: string): string {
  if (
    !relativePath ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    path.posix.isAbsolute(relativePath) ||
    relativePath
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || part === '.git')
  ) {
    throw new WorkspaceInputCaptureError(
      'unsupported',
      `Workspace input path is not repository-relative: ${relativePath}`,
    );
  }
  return path.join(root, relativePath);
}

async function checkCapturePath(root: string, relativePath: string): Promise<void> {
  captureInputPath(root, relativePath);
  const components = relativePath.split('/');
  let current = root;
  for (let index = 0; index < components.length; index++) {
    current = path.join(current, components[index]);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || (index < components.length - 1 && !stat.isDirectory())) {
      const refusalPath = components.slice(0, index + 1).join('/');
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace capture rejects symlinks and non-directory ancestors: ${relativePath}`,
        { path: refusalPath, kind: stat.isSymbolicLink() ? 'symlink' : 'non-regular' },
      );
    }
  }
  if ((await fs.realpath(path.dirname(current))) !== path.dirname(current)) {
    throw new WorkspaceInputCaptureError(
      'unsupported',
      `Workspace input escapes its canonical root: ${relativePath}`,
    );
  }
}

function assertCaptureInputIdentity(relativePath: string, expected: Stats, actual: Stats): void {
  if (expected.dev !== actual.dev || expected.ino !== actual.ino) {
    throw new WorkspaceInputCaptureError(
      'changed-input',
      `Workspace input identity changed during read: ${relativePath}; retry after writes settle`,
    );
  }
}

async function openCaptureRoot(root: string): Promise<NativeRootedDirectory> {
  try {
    const native = await loadOntoIndexNativeModule();
    if (!native.openRootedDirectory) throw new Error('unavailable');
    return native.openRootedDirectory(root);
  } catch {
    throw new WorkspaceInputCaptureError(
      'unsupported',
      'Secure workspace input access is unavailable; install the native addon with rooted file access support',
    );
  }
}

async function readCaptureInput(
  rootPath: string,
  rootHandle: NativeRootedDirectory,
  relativePath: string,
  configuration: boolean,
  check: () => void,
  maxBytes?: number,
): Promise<{ content: Buffer; executable: boolean }> {
  check();
  const filename = await captureReadPath(rootPath, relativePath, configuration);
  if (filename === null)
    throw new WorkspaceInputCaptureError(
      'changed-input',
      `Configuration disappeared: ${relativePath}`,
    );
  const beforeOpen = await fs.lstat(filename);
  if (!beforeOpen.isFile())
    throw new WorkspaceInputCaptureError(
      'unsupported',
      `Workspace input is not a regular file: ${relativePath}`,
    );
  if (!(beforeOpen.mode & 0o444))
    throw Object.assign(new Error(`Workspace input is not readable: ${relativePath}`), {
      code: 'EACCES',
    });
  let handle: Awaited<ReturnType<typeof openRootedFile>>;
  try {
    handle = await openRootedFile(rootHandle, path.relative(rootPath, filename));
  } catch {
    throw new WorkspaceInputCaptureError(
      'changed-input',
      `Secure workspace input open refused: ${relativePath}; retry after writes settle`,
    );
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile())
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace input is not a readable regular file: ${relativePath}`,
      );
    if (!(stat.mode & 0o444))
      throw Object.assign(new Error(`Workspace input is not readable: ${relativePath}`), {
        code: 'EACCES',
      });
    assertCaptureInputIdentity(relativePath, beforeOpen, stat);
    const content = Buffer.alloc(
      maxBytes === undefined ? stat.size + 1 : Math.min(stat.size, maxBytes),
    );
    let length = 0;
    while (length < content.length) {
      check();
      const result = await handle.read(content, length, content.length - length, null);
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    if (length !== (maxBytes === undefined ? stat.size : Math.min(stat.size, maxBytes)))
      throw new WorkspaceInputCaptureError(
        'changed-input',
        `Workspace input changed during read: ${relativePath}`,
      );
    if ((await captureReadPath(rootPath, relativePath, configuration)) !== filename)
      throw new WorkspaceInputCaptureError(
        'changed-input',
        `Configuration changed: ${relativePath}`,
      );
    assertCaptureInputIdentity(relativePath, stat, await fs.lstat(filename));
    const value = content.subarray(0, length);
    if (configuration) checkResolverConfiguration(relativePath, value);
    return { content: value, executable: Boolean(stat.mode & 0o111) };
  } finally {
    await handle.close();
  }
}

export async function captureReadPath(
  root: string,
  relativePath: string,
  configuration: boolean,
): Promise<string | null> {
  const filename = captureInputPath(root, relativePath);
  if (
    configuration &&
    CAPTURE_CONFIGURATION.test(path.basename(relativePath)) &&
    !['.gitignore', '.ontoindexignore'].includes(path.basename(relativePath)) &&
    (await fs.lstat(filename)).isSymbolicLink()
  ) {
    const directory = path.posix.dirname(relativePath);
    if (directory !== '.') await checkCapturePath(root, directory);
    let target: string;
    try {
      target = await fs.realpath(filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new WorkspaceInputCaptureError(
          'unsupported',
          `Workspace capture cannot read input: ${(error as Error).message}`,
          { path: relativePath, kind: 'symlink' },
        );
      }
      throw error;
    }
    const targetRelative = path.relative(root, target);
    if (
      targetRelative === '..' ||
      targetRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(targetRelative)
    ) {
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace configuration symlink escapes its repository: ${relativePath}`,
        { path: relativePath, kind: 'symlink' },
      );
    }
    if (targetRelative) await checkCapturePath(root, targetRelative);
    if (!(await fs.lstat(target)).isFile()) {
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace capture requires regular input: ${relativePath}`,
        { path: relativePath, kind: 'non-regular' },
      );
    }
    return target;
  }
  await checkCapturePath(root, relativePath);
  return filename;
}

/** Category-specific resolver root validation for workspace capture. */
function checkResolverConfiguration(relativePath: string, content: Buffer): void {
  if (!/^(?:ts|js)config.*\.json$/.test(path.basename(relativePath))) return;
  let config;
  try {
    const source = content.toString('utf8');
    let json = '';
    let quoted = false;
    let pendingComma = false;
    let previousToken = '';
    for (let index = 0; index < source.length; index++) {
      const char = source[index];
      if (quoted) {
        json += char;
        if (char === '\\') json += source[++index] ?? '';
        else if (char === '"') {
          quoted = false;
          previousToken = '"';
        }
        continue;
      }
      if (char === '/' && source[index + 1] === '/') {
        while (
          index + 1 < source.length &&
          source[index + 1] !== '\r' &&
          source[index + 1] !== '\n'
        )
          index++;
        json += ' ';
        continue;
      }
      if (char === '/' && source[index + 1] === '*') {
        const end = source.indexOf('*/', index + 2);
        if (end === -1) throw new Error('Unterminated JSONC comment');
        index = end + 1;
        json += ' ';
        continue;
      }
      if (!char.trim()) {
        json += char;
        continue;
      }
      // Defer a separator so only a comma after a value can become trailing.
      if (pendingComma) {
        if (char !== ']' && char !== '}') json += ',';
        pendingComma = false;
      }
      if (char === ',' && previousToken && !'{[:,'.includes(previousToken)) pendingComma = true;
      else json += char;
      previousToken = char;
      if (char === '"') quoted = true;
    }
    config = JSON.parse(json + (pendingComma ? ',' : ''));
  } catch {
    throw new WorkspaceInputCaptureError(
      'unsupported',
      `Cannot verify resolver roots in ${relativePath}; use a supported JSON configuration`,
    );
  }
  const invalid = (): never => {
    throw new WorkspaceInputCaptureError(
      'unsupported',
      `Cannot verify resolver roots in ${relativePath}; use a supported JSON configuration`,
    );
  };
  const record = (value: unknown): Record<string, unknown> => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid();
    return value as Record<string, unknown>;
  };
  const strings = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) return invalid();
    return value;
  };
  const directory = path.posix.dirname(relativePath);
  const checkRoot = (root: unknown, base = directory): void => {
    if (typeof root !== 'string') return invalid();
    if (
      path.posix.isAbsolute(root) ||
      path.win32.isAbsolute(root) ||
      root.includes('\\') ||
      path.posix.normalize(path.posix.join(base, root)).split('/').includes('..')
    ) {
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Resolver root in ${relativePath} requires external inputs: ${root}`,
      );
    }
  };
  const configuration = record(config);
  const options =
    configuration.compilerOptions === undefined ? {} : record(configuration.compilerOptions);
  if (options.baseUrl !== undefined) checkRoot(options.baseUrl);
  for (const field of ['rootDirs', 'typeRoots']) {
    if (options[field] !== undefined) {
      for (const root of strings(options[field])) checkRoot(root);
    }
  }
  if (options.paths !== undefined) {
    const baseUrl = options.baseUrl === undefined ? '.' : (options.baseUrl as string);
    const base = path.posix.join(directory, baseUrl);
    for (const substitutions of Object.values(record(options.paths))) {
      for (const root of strings(substitutions)) checkRoot(root, base);
    }
  }
  if (configuration.extends !== undefined) {
    const roots =
      typeof configuration.extends === 'string'
        ? [configuration.extends]
        : strings(configuration.extends);
    for (const root of roots) checkRoot(root);
  }
  if (configuration.references !== undefined) {
    if (!Array.isArray(configuration.references)) return invalid();
    for (const reference of configuration.references) checkRoot(record(reference).path);
  }
}

async function workspaceConfigurationPaths(
  root: string,
  includePaths: readonly string[] | undefined,
  check: () => void,
  readFile?: (relativePath: string, maxBytes?: number) => Promise<Buffer>,
): Promise<string[]> {
  for (const filename of ['.gitignore', '.ontoindexignore']) {
    try {
      await checkCapturePath(root, filename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Catalog manifests are consumed independently of source scopes and ignore rules.
  // Stream the catalog's exact patterns through the same path-safety checks.
  const catalogPaths: string[] = [];
  for await (const entry of globStream(Object.values(ANALYSIS_MANIFEST_PATTERNS), {
    cwd: root,
    nodir: true,
  })) {
    check();
    const relativePath = String(entry);
    await checkCapturePath(root, relativePath);
    const stat = await fs.lstat(captureInputPath(root, relativePath));
    if (!stat.isFile())
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace capture requires regular input: ${relativePath}`,
        { path: relativePath, kind: 'non-regular' },
      );
    catalogPaths.push(relativePath);
  }
  if (includePaths) {
    const directories = new Set<string>(['.']);
    for (const relativePath of includePaths) {
      captureInputPath(root, relativePath);
      let directory = path.posix.dirname(relativePath);
      while (directory !== '.') {
        directories.add(directory);
        directory = path.posix.dirname(directory);
      }
    }
    // loadCSharpProjectConfig scans .csproj files below the root, so those directories
    // are resolver inputs even when off the include chain.
    const queue: string[] = ['.'];
    while (queue.length > 0) {
      check();
      const directory = queue.shift()!;
      directories.add(directory);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(path.join(root, directory), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (
          !entry.isDirectory() ||
          ['node_modules', '.git', 'bin', 'obj', '.ontoindex'].includes(entry.name)
        )
          continue;
        const childDirectory = directory === '.' ? entry.name : `${directory}/${entry.name}`;
        try {
          await fs.lstat(path.join(root, childDirectory, '.git'));
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        queue.push(childDirectory);
      }
    }
    const paths: string[] = [];
    for (const directory of [...directories].sort()) {
      check();
      if (directory !== '.') await checkCapturePath(root, directory);
      for (const name of await fs.readdir(path.join(root, directory))) {
        check();
        if (!CAPTURE_CONFIGURATION.test(name)) continue;
        const relativePath = directory === '.' ? name : `${directory}/${name}`;
        const filename = await captureReadPath(root, relativePath, true);
        if (filename === null) continue;
        const stat = await fs.lstat(filename);
        if (!stat.isFile())
          throw new WorkspaceInputCaptureError(
            'unsupported',
            `Workspace capture requires regular input: ${relativePath}`,
            { path: relativePath, kind: 'non-regular' },
          );
        paths.push(relativePath);
      }
    }
    return [...new Set([...paths, ...catalogPaths])].sort();
  }
  const ignore = await createIgnoreFilter(root, { readFile });
  const paths: string[] = [];
  // The canonical walker owns eligibility; this pass only rejects unsafe inputs
  // and adds configuration files that its built-in filename policy excludes.
  const filter = {
    childrenIgnored: ignore.childrenIgnored,
    ignored: (entry: Parameters<typeof ignore.ignored>[0]) =>
      CAPTURE_CONFIGURATION.test(entry.name) ? false : ignore.ignored(entry),
  };
  for await (const entry of globStream('**/*', {
    cwd: root,
    dot: true,
    nodir: false,
    ignore: filter,
  })) {
    check();
    const relativePath = String(entry);
    const stat = await fs.lstat(captureInputPath(root, relativePath));
    if (stat.isSymbolicLink()) {
      if (
        CAPTURE_CONFIGURATION.test(path.basename(relativePath)) &&
        (await captureReadPath(root, relativePath, true)) !== null
      )
        paths.push(relativePath);
      continue;
    }
    await checkCapturePath(root, relativePath);
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new WorkspaceInputCaptureError(
        'unsupported',
        `Workspace capture requires regular input: ${relativePath}`,
        { path: relativePath, kind: 'non-regular' },
      );
    }
    if (stat.isFile() && CAPTURE_CONFIGURATION.test(path.basename(relativePath)))
      paths.push(relativePath);
  }
  return [...new Set([...paths, ...catalogPaths])].sort();
}

export async function workspaceConfigurationIdentity(
  repoPath: string,
  options: {
    includePaths?: readonly string[];
    inputPaths?: readonly string[];
    signal?: AbortSignal;
    deadline?: number;
  } = {},
): Promise<{ configurationDigest: string; parserIdentity: string; inputDigest?: string }> {
  const deadline = Math.min(options.deadline ?? Infinity, performance.now() + 60_000);
  const check = () => {
    if (options.signal?.aborted)
      throw new WorkspaceInputCaptureError('cancelled', 'Workspace input capture was cancelled');
    if (!(deadline > performance.now()))
      throw new WorkspaceInputCaptureError(
        'timeout',
        'Workspace input identity exceeded its request deadline',
      );
  };
  check();
  const root = await fs.realpath(repoPath);
  const rootHandle = await openCaptureRoot(root);
  try {
    const readFile = async (relativePath: string, maxBytes?: number) =>
      (await readCaptureInput(root, rootHandle, relativePath, false, check, maxBytes)).content;
    const configs = await workspaceConfigurationPaths(root, options.includePaths, check, readFile);
    const configPaths = new Set(configs);
    const inputPaths = [...new Set([...configs, ...(options.inputPaths ?? [])])].sort();
    const entries: CapturedSourceEntry[] = [];
    for (const relativePath of inputPaths) {
      check();
      const { content: value, executable } = await readCaptureInput(
        root,
        rootHandle,
        relativePath,
        configPaths.has(relativePath),
        check,
      );
      entries.push({
        path: relativePath,
        byteLength: value.length,
        digest: createHash('sha256').update(value).digest('hex'),
        executable,
      });
    }
    const configurationDigest = workspaceConfigurationDigest(
      entries.filter((entry) => configPaths.has(entry.path)),
      await workspaceIgnorePolicyDigest(root, readFile),
    );
    const parserIdentity = await workspaceParserIdentity();
    check();
    return {
      configurationDigest,
      parserIdentity,
      ...(options.inputPaths === undefined
        ? {}
        : {
            inputDigest: createHash('sha256')
              .update(JSON.stringify([parserIdentity, configurationDigest, entries]))
              .digest('hex'),
          }),
    };
  } finally {
    rootHandle.close();
  }
}

/** Materialize and verify working-file bytes; never use stat timestamps as identity. */
export async function captureWorkspaceInputs(
  repoPath: string,
  options: WorkspaceInputCaptureOptions = {},
): Promise<WorkspaceInputCapture> {
  const deadline = Math.min(options.deadline ?? Infinity, performance.now() + 60_000);
  const check = () => {
    if (options.signal?.aborted)
      throw new WorkspaceInputCaptureError('cancelled', 'Workspace input capture was cancelled');
    if (!Number.isFinite(deadline) || performance.now() >= deadline) {
      throw new WorkspaceInputCaptureError(
        'timeout',
        'Workspace input capture exceeded its request deadline; retry the request',
      );
    }
  };
  check();
  const canonicalRepoPath = await fs.realpath(repoPath);
  const parserIdentity = options.parserIdentity ?? (await workspaceParserIdentity());
  const { storagePath } = getStoragePaths(canonicalRepoPath);
  const captureParent = path.join(storagePath, 'workspace-inputs');
  // Check each existing ancestor before creating anything under the source root.
  for (const relativePath of ['.ontoindex', '.ontoindex/workspace-inputs']) {
    try {
      await checkCapturePath(canonicalRepoPath, relativePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await fs
      .mkdir(path.join(canonicalRepoPath, relativePath), { mode: 0o700 })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
  }

  const assertIgnoreFilesRegular = async () => {
    for (const filename of ['.gitignore', '.ontoindexignore']) {
      try {
        await checkCapturePath(canonicalRepoPath, filename);
        const stat = await fs.lstat(captureInputPath(canonicalRepoPath, filename));
        if (!stat.isFile()) {
          throw new WorkspaceInputCaptureError(
            'unsupported',
            `Workspace ignore file is not a regular file: ${filename}`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  };
  await assertIgnoreFilesRegular();

  const identity = async () => {
    check();
    // A pointer that moves during the read is a real race: fail closed. Other untrusted
    // pairs keep the owner's tolerant behavior, with authority recorded in the identity.
    const active = await readActiveGenerationMeta(storagePath);
    if (active.reason === 'active-generation-changed-during-read') {
      throw new WorkspaceInputCaptureError(
        'changed-input',
        'Active index generation changed during the identity read',
      );
    }
    const meta = active.meta ?? (await loadMeta(storagePath));
    return {
      head: getCurrentCommit(canonicalRepoPath) || null,
      baseCommit: meta?.lastCommit || null,
      baseGenerationId: active.activeGeneration?.generationId ?? meta?.generationId ?? null,
      baseAuthority: `${active.authority}:${active.reason ?? ''}`,
    };
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    check();
    await sweepDeadCaptures(captureParent).catch(() => {});
    const captureRoot = await fs.mkdtemp(path.join(captureParent, 'capture-'));
    const owned = await fs.lstat(captureRoot);
    let disposing: Promise<void> | undefined;
    const dispose = () =>
      (disposing ??= (async () => {
        const current = await fs.lstat(captureRoot).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (!current) return;
        if (
          current.isSymbolicLink() ||
          !current.isDirectory() ||
          current.dev !== owned.dev ||
          current.ino !== owned.ino ||
          (await fs.realpath(captureRoot)) !== captureRoot
        ) {
          throw new WorkspaceInputCaptureError(
            'unsupported',
            `Cannot safely dispose changed workspace capture: ${captureRoot}`,
          );
        }
        await fs.rm(captureRoot, { recursive: true, force: true });
        await removeCaptureOwner(captureRoot);
      })());
    try {
      await fs.chmod(captureRoot, 0o700);
      await writeCaptureOwner(captureRoot);
      const before = await identity();
      const readManifest = async (
        root: string,
        copy: boolean,
        executableEntries?: Map<string, CapturedSourceEntry>,
      ) => {
        const rootHandle = await openCaptureRoot(root);
        try {
          const readFile = async (relativePath: string, maxBytes?: number) =>
            (await readCaptureInput(root, rootHandle, relativePath, false, check, maxBytes))
              .content;
          const configs = await workspaceConfigurationPaths(
            root,
            options.includePaths,
            check,
            readFile,
          );
          return await computeSourceManifest(root, {
            ...(options.includePaths ? { includePaths: options.includePaths } : {}),
            capture: {
              parserIdentity,
              configurationPaths: configs,
              check,
              readFile,
              read: async (relativePath) => {
                check();
                await options.hooks?.beforeRead?.(relativePath, attempt);
                const result = await readCaptureInput(
                  root,
                  rootHandle,
                  relativePath,
                  configs.includes(relativePath),
                  check,
                );
                return {
                  content: result.content,
                  executable: executableEntries?.get(relativePath)?.executable ?? result.executable,
                };
              },
              onEntry: copy
                ? async (entry, content) => {
                    const target = captureInputPath(captureRoot, entry.path);
                    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                    await fs.writeFile(target, content, { mode: 0o600, flag: 'wx' });
                  }
                : undefined,
            },
          });
        } finally {
          rootHandle.close();
        }
      };
      await assertIgnoreFilesRegular();
      const manifest = await readManifest(canonicalRepoPath, true);
      await options.hooks?.afterCopy?.({ attempt, captureRoot });
      await options.hooks?.beforeVerify?.({ attempt, captureRoot });
      await assertIgnoreFilesRegular();
      const live = await readManifest(canonicalRepoPath, false);
      const copied = await readManifest(
        captureRoot,
        false,
        new Map(manifest.workspaceCapture!.entries.map((entry) => [entry.path, entry])),
      );
      const after = await identity();
      check();
      if (
        !manifestsMatch(manifest, live) ||
        !manifestsMatch(manifest, copied) ||
        sourceManifestDigest(manifest) !== sourceManifestDigest(live) ||
        sourceManifestDigest(manifest) !== sourceManifestDigest(copied) ||
        JSON.stringify(before) !== JSON.stringify(after)
      ) {
        throw new WorkspaceInputCaptureError(
          'changed-input',
          'Workspace inputs or base identity changed during capture; retry the request',
        );
      }
      manifest.head = before.head;
      const capturedPaths = manifest.workspaceCapture!.entries.map((entry) => entry.path);
      const tracked = before.head
        ? await execFileText('git', ['ls-tree', '-r', '--name-only', '-z', before.head], {
            cwd: canonicalRepoPath,
            timeoutMs: Math.min(GIT_TIMEOUT_MS, Math.max(1, deadline - performance.now())),
            maxBuffer: null,
          })
        : '';
      check();
      const captured = new Set(capturedPaths);
      const tombstoneRoot = await openCaptureRoot(captureRoot);
      let ignore: Awaited<ReturnType<typeof loadIgnorePolicy>>['ignoreRules'];
      let includedBinSourcePaths: ReadonlySet<string>;
      try {
        const readCapturedIgnore = async (relativePath: string, maxBytes?: number) =>
          (await readCaptureInput(captureRoot, tombstoneRoot, relativePath, false, check, maxBytes))
            .content;
        const ignorePolicy = await loadIgnorePolicy(captureRoot, {
          readFile: readCapturedIgnore,
        });
        ignore = ignorePolicy.ignoreRules;
        includedBinSourcePaths = ignorePolicy.includedBinSourcePaths;
      } finally {
        tombstoneRoot.close();
      }
      const tombstones = tracked
        .split('\0')
        .filter(
          (file) =>
            file &&
            !captured.has(file) &&
            (isSourceFilePath(file) || includedBinSourcePaths.has(file)) &&
            !shouldIgnorePath(file, { includedBinSourcePaths }) &&
            !ignore?.ignores(file),
        )
        .sort();
      return {
        canonicalRepoPath,
        captureRoot,
        manifest,
        manifestDigest: sourceManifestDigest(manifest),
        head: before.head,
        baseCommit: before.baseCommit,
        baseGenerationId: before.baseGenerationId,
        parserIdentity,
        configurationDigest: manifest.workspaceCapture!.configurationDigest,
        capturedPaths,
        tombstones,
        totalBytes: manifest.workspaceCapture!.entries.reduce(
          (total, entry) => total + entry.byteLength,
          0,
        ),
        dispose,
      };
    } catch (error) {
      await dispose();
      check();
      const code = (error as NodeJS.ErrnoException).code;
      const unsupported =
        code && ['ELOOP', 'ENXIO', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(code);
      if (attempt < 2 && (code === 'ENOENT' || code === 'changed-input' || unsupported)) continue;
      if (unsupported) {
        throw new WorkspaceInputCaptureError(
          'unsupported',
          `Workspace capture cannot read input: ${(error as Error).message}`,
        );
      }
      throw error;
    }
  }
  throw new WorkspaceInputCaptureError(
    'changed-input',
    'Workspace inputs changed during both capture attempts; retry after writes settle',
  );
}
