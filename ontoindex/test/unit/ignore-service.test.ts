import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { glob } from 'glob';
import { execFileSync } from 'node:child_process';
import {
  shouldIgnorePath,
  isHardcodedIgnoredDirectory,
  loadIgnoreRules,
  loadIncludedBinSourcePaths,
  createIgnoreFilter,
  explainPathScope,
} from '../../src/config/ignore-service.js';

describe('shouldIgnorePath', () => {
  describe('version control directories', () => {
    it.each(['.git', '.svn', '.hg', '.bzr'])('ignores %s directory', (dir) => {
      expect(shouldIgnorePath(`${dir}/config`)).toBe(true);
      expect(shouldIgnorePath(`project/${dir}/HEAD`)).toBe(true);
    });
  });

  describe('IDE/editor directories', () => {
    it.each(['.idea', '.vscode', '.vs'])('ignores %s directory', (dir) => {
      expect(shouldIgnorePath(`${dir}/settings.json`)).toBe(true);
    });
  });

  describe('dependency directories', () => {
    it.each([
      'node_modules',
      'vendor',
      'venv',
      '.venv',
      '__pycache__',
      'site-packages',
      '.mypy_cache',
      '.pytest_cache',
    ])('ignores %s directory', (dir) => {
      expect(shouldIgnorePath(`project/${dir}/some-file.js`)).toBe(true);
    });
  });

  describe('build output directories', () => {
    it.each([
      'dist',
      'build',
      'out',
      'output',
      'bin',
      'obj',
      'target',
      '.next',
      '.nuxt',
      '.vercel',
      '.parcel-cache',
      '.turbo',
    ])('ignores %s directory', (dir) => {
      expect(shouldIgnorePath(`${dir}/bundle.js`)).toBe(true);
    });
  });

  describe('test/coverage directories', () => {
    it.each(['coverage', '__tests__', '__mocks__', '.nyc_output'])(
      'ignores %s directory',
      (dir) => {
        expect(shouldIgnorePath(`${dir}/results.json`)).toBe(true);
      },
    );
  });

  describe('ignored file extensions', () => {
    it.each([
      // Images
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.svg',
      '.ico',
      '.webp',
      // Archives
      '.zip',
      '.tar',
      '.gz',
      '.rar',
      // Binary/Compiled
      '.exe',
      '.dll',
      '.so',
      '.dylib',
      '.class',
      '.jar',
      '.pyc',
      '.wasm',
      // Documents
      '.pdf',
      '.doc',
      '.docx',
      // Media
      '.mp4',
      '.mp3',
      '.wav',
      // Fonts
      '.woff',
      '.woff2',
      '.ttf',
      // Databases
      '.db',
      '.sqlite',
      // Source maps
      '.map',
      // Lock files
      '.lock',
      // Certificates
      '.pem',
      '.key',
      '.crt',
      // Data files
      '.csv',
      '.parquet',
      '.pkl',
    ])('ignores files with %s extension', (ext) => {
      expect(shouldIgnorePath(`assets/file${ext}`)).toBe(true);
    });
  });

  describe('ignored files by exact name', () => {
    it.each([
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'composer.lock',
      'Cargo.lock',
      'go.sum',
      '.gitignore',
      '.gitattributes',
      '.npmrc',
      '.editorconfig',
      '.prettierrc',
      '.eslintignore',
      '.dockerignore',
      'LICENSE',
      'LICENSE.md',
      'CHANGELOG.md',
      '.env',
      '.env.local',
      '.env.production',
    ])('ignores %s', (fileName) => {
      expect(shouldIgnorePath(fileName)).toBe(true);
      expect(shouldIgnorePath(`project/${fileName}`)).toBe(true);
    });
  });

  describe('compound extensions', () => {
    it('ignores .min.js files', () => {
      expect(shouldIgnorePath('dist/bundle.min.js')).toBe(true);
    });

    it('ignores .bundle.js files', () => {
      expect(shouldIgnorePath('dist/app.bundle.js')).toBe(true);
    });

    it('ignores .chunk.js files', () => {
      expect(shouldIgnorePath('dist/vendor.chunk.js')).toBe(true);
    });

    it('ignores .min.css files', () => {
      expect(shouldIgnorePath('dist/styles.min.css')).toBe(true);
    });
  });

  describe('generated files', () => {
    it('ignores .generated. files', () => {
      expect(shouldIgnorePath('src/api.generated.ts')).toBe(true);
    });

    it('ignores packed application bundles', () => {
      expect(shouldIgnorePath('web-apps/apps/pdfeditor/main/app_pack.js')).toBe(true);
    });

    it('ignores TypeScript declaration files', () => {
      expect(shouldIgnorePath('types/index.d.ts')).toBe(true);
    });
  });

  describe('third-party/generated source directories', () => {
    it.each([
      'core/DesktopEditor/freetype-2.10.4/src/base/ftbase.c',
      'core/DesktopEditor/freetype_names/ftname.c',
      'core/DesktopEditor/xml/libxml2/parser.c',
      'core/DesktopEditor/cximage/libpsd/psd.c',
      'core/DesktopEditor/agg-2.4/src/agg_path_storage.cpp',
      'core/OOXML/XlsbFormat/Biff12_records/BeginSxView.cpp',
      'core/OOXML/XlsbFormat/Biff12_unions/CompositeObject.cpp',
      'onlyoffice.github.io/sdkjs-plugins/v1/plugins-ui.js',
      'desktop-sdk/ChromiumBasedEditors/plugins/ai-agent/deploy/theme.js',
    ])('ignores expensive vendored/generated tree %s', (filePath) => {
      expect(shouldIgnorePath(filePath)).toBe(true);
    });

    it('can include third-party/generated trees when explicitly requested', () => {
      const original = process.env.ONTOINDEX_INCLUDE_THIRD_PARTY;
      process.env.ONTOINDEX_INCLUDE_THIRD_PARTY = '1';
      try {
        expect(shouldIgnorePath('core/DesktopEditor/freetype-2.10.4/src/base/ftbase.c')).toBe(
          false,
        );
        expect(shouldIgnorePath('core/OOXML/XlsbFormat/Biff12_records/BeginSxView.cpp')).toBe(
          false,
        );
        expect(
          shouldIgnorePath('desktop-sdk/ChromiumBasedEditors/plugins/ai-agent/deploy/theme.js'),
        ).toBe(false);
      } finally {
        if (original === undefined) {
          delete process.env.ONTOINDEX_INCLUDE_THIRD_PARTY;
        } else {
          process.env.ONTOINDEX_INCLUDE_THIRD_PARTY = original;
        }
      }
    });
  });

  describe('Windows path normalization', () => {
    it('normalizes backslashes to forward slashes', () => {
      expect(shouldIgnorePath('node_modules\\express\\index.js')).toBe(true);
      expect(shouldIgnorePath('project\\.git\\HEAD')).toBe(true);
    });
  });

  describe('files that should NOT be ignored', () => {
    it.each([
      'src/index.ts',
      'src/components/Button.tsx',
      'lib/utils.py',
      'cmd/server/main.go',
      'src/main.rs',
      'app/Models/User.php',
      'Sources/App.swift',
      'src/App.java',
      'src/main.c',
      'src/main.cpp',
      'src/Program.cs',
      'deploy/index.ts',
      'src/deploy/release.ts',
    ])('does not ignore source file %s', (filePath) => {
      expect(shouldIgnorePath(filePath)).toBe(false);
    });
  });
});

describe('isHardcodedIgnoredDirectory', () => {
  it('returns true for known ignored directories', () => {
    expect(isHardcodedIgnoredDirectory('node_modules')).toBe(true);
    expect(isHardcodedIgnoredDirectory('.git')).toBe(true);
    expect(isHardcodedIgnoredDirectory('dist')).toBe(true);
    expect(isHardcodedIgnoredDirectory('__pycache__')).toBe(true);
    expect(isHardcodedIgnoredDirectory('freetype-2.10.4')).toBe(true);
    expect(isHardcodedIgnoredDirectory('Biff12_records')).toBe(true);
  });

  it('returns false for source directories', () => {
    expect(isHardcodedIgnoredDirectory('src')).toBe(false);
    expect(isHardcodedIgnoredDirectory('lib')).toBe(false);
    expect(isHardcodedIgnoredDirectory('app')).toBe(false);
    expect(isHardcodedIgnoredDirectory('deploy')).toBe(false);
    expect(isHardcodedIgnoredDirectory('local')).toBe(false);
  });
});

describe('loadIgnoreRules', () => {
  it('loads secure ignore bytes without opening pathname files', async () => {
    const readFile = vi.fn(async (filename: string) => {
      if (filename === '.gitignore') return Buffer.from('private.ts\n');
      throw Object.assign(new Error('absent'), { code: 'ENOENT' });
    });
    const rules = await loadIgnoreRules('/nonexistent/secure-repository', {
      noGitignore: false,
      readFile,
    });
    expect(rules?.ignores('private.ts')).toBe(true);
    expect(readFile.mock.calls).toEqual([['.gitignore'], ['.ontoindexignore']]);
  });

  it('propagates unsafe secure reads without pathname fallback', async () => {
    const error = Object.assign(new Error('unsafe ignore'), { code: 'ELOOP' });
    await expect(
      loadIgnoreRules('/nonexistent/secure-repository', {
        noGitignore: false,
        readFile: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
  });

  it('treats secure ENOENT reads as absent ignore files', async () => {
    await expect(
      loadIgnoreRules('/nonexistent/secure-repository', {
        readFile: async () => {
          throw Object.assign(new Error('absent'), { code: 'ENOENT' });
        },
      }),
    ).resolves.toBeNull();
  });

  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-ignore-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns null when no ignore files exist', async () => {
    const result = await loadIgnoreRules(tmpDir);
    expect(result).toBeNull();
  });

  it('does not block on a FIFO ignore file', async () => {
    const fifo = path.join(tmpDir, '.gitignore');
    execFileSync('mkfifo', [fifo]);
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const result = await Promise.race([
        loadIgnoreRules(tmpDir),
        new Promise<'blocked'>((resolve) => setTimeout(() => resolve('blocked'), 2000)),
      ]);
      warn.mockRestore();
      expect(result).toBeNull();
    } finally {
      await fs.rm(fifo, { force: true });
    }
  });

  it('parses .gitignore file', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'data/\nlogs/\n');
    const ig = await loadIgnoreRules(tmpDir);
    expect(ig).not.toBeNull();
    expect(ig!.ignores('data/file.txt')).toBe(true);
    expect(ig!.ignores('logs/app.log')).toBe(true);
    expect(ig!.ignores('src/index.ts')).toBe(false);
    await fs.unlink(path.join(tmpDir, '.gitignore'));
  });

  it('parses .ontoindexignore file', async () => {
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), 'vendor/\n*.test.ts\n');
    const ig = await loadIgnoreRules(tmpDir);
    expect(ig).not.toBeNull();
    expect(ig!.ignores('vendor/lib.js')).toBe(true);
    expect(ig!.ignores('src/app.test.ts')).toBe(true);
    expect(ig!.ignores('src/app.ts')).toBe(false);
    await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
  });

  it('combines both files', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'data/\n');
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), 'vendor/\n');
    const ig = await loadIgnoreRules(tmpDir);
    expect(ig).not.toBeNull();
    expect(ig!.ignores('data/file.txt')).toBe(true);
    expect(ig!.ignores('vendor/lib.js')).toBe(true);
    expect(ig!.ignores('src/index.ts')).toBe(false);
    await fs.unlink(path.join(tmpDir, '.gitignore'));
    await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
  });

  it('handles comments and blank lines', async () => {
    await fs.writeFile(
      path.join(tmpDir, '.gitignore'),
      '# comment\n\ndata/\n\n# another comment\n',
    );
    const ig = await loadIgnoreRules(tmpDir);
    expect(ig).not.toBeNull();
    expect(ig!.ignores('data/file.txt')).toBe(true);
    expect(ig!.ignores('src/index.ts')).toBe(false);
    await fs.unlink(path.join(tmpDir, '.gitignore'));
  });
});

describe('createIgnoreFilter', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-filter-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('creates a filter with ignored and childrenIgnored methods', async () => {
    const filter = await createIgnoreFilter(tmpDir);
    expect(typeof filter.ignored).toBe('function');
    expect(typeof filter.childrenIgnored).toBe('function');
  });

  it('childrenIgnored returns true for hardcoded directories', async () => {
    const filter = await createIgnoreFilter(tmpDir);
    // Simulate a Path-like object
    const mockPath = { name: 'node_modules', relative: () => 'node_modules' } as any;
    expect(filter.childrenIgnored(mockPath)).toBe(true);

    const freetypePath = {
      name: 'freetype-2.10.4',
      relative: () => 'core/freetype-2.10.4',
    } as any;
    expect(filter.childrenIgnored(freetypePath)).toBe(true);

    const generatedDeployPath = {
      name: 'deploy',
      relative: () => 'desktop-sdk/ChromiumBasedEditors/plugins/ai-agent/deploy',
    } as any;
    expect(filter.childrenIgnored(generatedDeployPath)).toBe(true);

    const deployPath = { name: 'deploy', relative: () => 'deploy' } as any;
    expect(filter.childrenIgnored(deployPath)).toBe(false);

    const srcPath = { name: 'src', relative: () => 'src' } as any;
    expect(filter.childrenIgnored(srcPath)).toBe(false);
  });

  it('childrenIgnored returns true for gitignored directories', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'local/\n');
    const filter = await createIgnoreFilter(tmpDir);

    const localPath = { name: 'local', relative: () => 'local' } as any;
    expect(filter.childrenIgnored(localPath)).toBe(true);

    const srcPath = { name: 'src', relative: () => 'src' } as any;
    expect(filter.childrenIgnored(srcPath)).toBe(false);

    await fs.unlink(path.join(tmpDir, '.gitignore'));
  });

  it('childrenIgnored returns true for bare-name directory patterns (no trailing slash)', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'local\n');
    const filter = await createIgnoreFilter(tmpDir);

    const localPath = { name: 'local', relative: () => 'local' } as any;
    expect(filter.childrenIgnored(localPath)).toBe(true);

    const srcPath = { name: 'src', relative: () => 'src' } as any;
    expect(filter.childrenIgnored(srcPath)).toBe(false);

    await fs.unlink(path.join(tmpDir, '.gitignore'));
  });

  it('childrenIgnored respects negation patterns (exclude-all + whitelist)', async () => {
    // Reproduces https://github.com/ontograph/ontoindex/issues/596
    // Pattern: `*` (exclude all) + `!iOS/` + `!iOS/**` (whitelist iOS)
    await fs.writeFile(
      path.join(tmpDir, '.ontoindexignore'),
      '*\n!iOS/\n!iOS/**\n!backend/\n!backend/living_plan/\n!backend/living_plan/**\n',
    );
    const filter = await createIgnoreFilter(tmpDir);

    // Whitelisted directories must NOT be pruned
    const iosPath = { name: 'iOS', relative: () => 'iOS' } as any;
    expect(filter.childrenIgnored(iosPath)).toBe(false);

    const backendPath = { name: 'backend', relative: () => 'backend' } as any;
    expect(filter.childrenIgnored(backendPath)).toBe(false);

    const livingPlanPath = { name: 'living_plan', relative: () => 'backend/living_plan' } as any;
    expect(filter.childrenIgnored(livingPlanPath)).toBe(false);

    // Non-whitelisted directories must still be pruned
    const srcPath = { name: 'src', relative: () => 'src' } as any;
    expect(filter.childrenIgnored(srcPath)).toBe(true);

    const libPath = { name: 'lib', relative: () => 'lib' } as any;
    expect(filter.childrenIgnored(libPath)).toBe(true);

    await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
  });

  it('childrenIgnored respects negation patterns without trailing slash (!dir vs !dir/)', async () => {
    // Per gitignore spec: `!iOS` (no slash) negates both files and directories
    // named `iOS`, while `!iOS/` is directory-only. The `ignore` package
    // normalizes both forms so that `ig.ignores('iOS/')` returns false in either case.
    // Ref: https://github.com/kaelzhang/node-ignore#2-filenames-and-dirnames (see #596)
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), '*\n!iOS\n!iOS/**\n');
    const filter = await createIgnoreFilter(tmpDir);

    // Bare negation `!iOS` must also un-ignore the iOS/ directory
    const iosPath = { name: 'iOS', relative: () => 'iOS' } as any;
    expect(filter.childrenIgnored(iosPath)).toBe(false);

    // Non-whitelisted directories still pruned
    const srcPath = { name: 'src', relative: () => 'src' } as any;
    expect(filter.childrenIgnored(srcPath)).toBe(true);

    await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
  });

  it('ignored respects negation patterns for files under whitelisted directories', async () => {
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), '*\n!iOS/\n!iOS/**\n');
    const filter = await createIgnoreFilter(tmpDir);

    // Files under whitelisted directory should NOT be ignored
    const swiftFile = { name: 'App.swift', relative: () => 'iOS/App.swift' } as any;
    expect(filter.ignored(swiftFile)).toBe(false);

    // Files outside whitelisted directory should be ignored
    const pyFile = { name: 'main.py', relative: () => 'scripts/main.py' } as any;
    expect(filter.ignored(pyFile)).toBe(true);

    await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
  });

  it('ignored returns true for file-glob patterns like *.log', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), '*.log\n');
    const filter = await createIgnoreFilter(tmpDir);

    const logPath = { name: 'app.log', relative: () => 'app.log' } as any;
    expect(filter.ignored(logPath)).toBe(true);

    const tsPath = { name: 'index.ts', relative: () => 'src/index.ts' } as any;
    expect(filter.ignored(tsPath)).toBe(false);

    await fs.unlink(path.join(tmpDir, '.gitignore'));
  });
});

describe('createIgnoreFilter root-file allowlist', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-filter-allowlist-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  async function getPath(relativePath: string) {
    const [entry] = await glob(relativePath, { cwd: tmpDir, withFileTypes: true });
    expect(entry).toBeDefined();
    return entry!;
  }

  it.each(['SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'CODE_OF_CONDUCT.md', 'LICENSE.md'])(
    'continues to ignore %s by default',
    async (fileName) => {
      await fs.writeFile(path.join(tmpDir, fileName), 'policy');
      const filter = await createIgnoreFilter(tmpDir);

      expect(filter.ignored(await getPath(fileName))).toBe(true);
    },
  );

  it.each(['SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'CODE_OF_CONDUCT.md', 'LICENSE.md'])(
    'includes an allowlisted root %s file',
    async (fileName) => {
      await fs.writeFile(path.join(tmpDir, fileName), 'policy');
      const filter = await createIgnoreFilter(tmpDir, { includeFiles: [fileName] });

      expect(filter.ignored(await getPath(fileName))).toBe(false);
    },
  );

  it('does not bypass built-in ignores for a non-allowlisted root file', async () => {
    await fs.writeFile(path.join(tmpDir, 'package-lock.json'), '{}');
    const filter = await createIgnoreFilter(tmpDir, { includeFiles: ['package-lock.json'] });

    expect(filter.ignored(await getPath('package-lock.json'))).toBe(true);
  });

  it('does not include a nested file with the same name', async () => {
    await fs.mkdir(path.join(tmpDir, 'docs'));
    await fs.writeFile(path.join(tmpDir, 'docs', 'SECURITY.md'), 'policy');
    const filter = await createIgnoreFilter(tmpDir, { includeFiles: ['SECURITY.md'] });

    expect(filter.ignored(await getPath('docs/SECURITY.md'))).toBe(true);
  });

  it('does not include a symlink named SECURITY.md', async () => {
    await fs.writeFile(path.join(tmpDir, 'security-policy.md'), 'policy');
    await fs.symlink(path.join(tmpDir, 'security-policy.md'), path.join(tmpDir, 'SECURITY.md'));
    const filter = await createIgnoreFilter(tmpDir, { includeFiles: ['SECURITY.md'] });
    expect(filter.ignored(await getPath('SECURITY.md'))).toBe(true);
  });

  it('does not override a matching .gitignore rule', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'SECURITY.md\n');
    await fs.writeFile(path.join(tmpDir, 'SECURITY.md'), 'policy');
    const filter = await createIgnoreFilter(tmpDir, { includeFiles: ['SECURITY.md'] });

    expect(filter.ignored(await getPath('SECURITY.md'))).toBe(true);
  });

  it('does not match an allowlist entry with different casing', async () => {
    await fs.writeFile(path.join(tmpDir, 'security.md'), 'policy');
    const withAllowlist = await createIgnoreFilter(tmpDir, { includeFiles: ['SECURITY.md'] });
    const withoutAllowlist = await createIgnoreFilter(tmpDir);
    const entry = await getPath('security.md');

    // The built-in list is case-sensitive for this name, so the allowlist must not change the result.
    expect(withAllowlist.ignored(entry)).toBe(withoutAllowlist.ignored(entry));
  });
});

describe('explainPathScope', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-scope-test-'));
    await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'node_modules/pkg'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'src/index.ts'), 'export const value = 1;\n');
    await fs.writeFile(path.join(tmpDir, 'src/readme.txt'), 'notes\n');
    await fs.writeFile(path.join(tmpDir, 'src/api.generated.ts'), 'export const generated = 1;\n');
    await fs.writeFile(path.join(tmpDir, 'node_modules/pkg/index.js'), 'module.exports = {};\n');
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns builtin-ignore for hardcoded ignored directories', async () => {
    const result = await explainPathScope(tmpDir, 'node_modules/pkg/index.js');

    expect(result.included).toBe(false);
    expect(result.reason).toBe('builtin-ignore');
    expect(result.source).toBe('builtin');
    expect(result.matchedPattern).toBe('node_modules');
  });

  it('returns ontoindexignore for .ontoindexignore matches', async () => {
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), 'src/private.ts\n');
    await fs.writeFile(path.join(tmpDir, 'src/private.ts'), 'export const secret = 1;\n');
    try {
      const result = await explainPathScope(tmpDir, 'src/private.ts');

      expect(result.included).toBe(false);
      expect(result.reason).toBe('ontoindexignore');
      expect(result.source).toBe('.ontoindexignore');
    } finally {
      await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
      await fs.unlink(path.join(tmpDir, 'src/private.ts'));
    }
  });

  it('returns gitignore for .gitignore matches', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'src/local.ts\n');
    await fs.writeFile(path.join(tmpDir, 'src/local.ts'), 'export const local = 1;\n');
    try {
      const result = await explainPathScope(tmpDir, 'src/local.ts');

      expect(result.included).toBe(false);
      expect(result.reason).toBe('gitignore');
      expect(result.source).toBe('.gitignore');
    } finally {
      await fs.unlink(path.join(tmpDir, '.gitignore'));
      await fs.unlink(path.join(tmpDir, 'src/local.ts'));
    }
  });

  it('returns included-extension for source files', async () => {
    const result = await explainPathScope(tmpDir, 'src/index.ts');

    expect(result.included).toBe(true);
    expect(result.reason).toBe('included-extension');
    expect(result.source).toBe('extension');
    expect(result.matchedPattern).toBe('.ts');
  });

  it('returns unsupported-extension for files without ignored or source extensions', async () => {
    const result = await explainPathScope(tmpDir, 'src/readme.txt');

    expect(result.included).toBe(false);
    expect(result.reason).toBe('unsupported-extension');
    expect(result.source).toBe('extension');
  });

  it('returns generated for generated source files', async () => {
    const result = await explainPathScope(tmpDir, 'src/api.generated.ts');

    expect(result.included).toBe(false);
    expect(result.reason).toBe('generated');
    expect(result.source).toBe('builtin');
  });

  it('returns missing for paths that do not exist', async () => {
    const result = await explainPathScope(tmpDir, 'src/missing.ts');

    expect(result.included).toBe(false);
    expect(result.reason).toBe('missing');
  });
});

describe('repository-root bin source opt-in', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-bin-scope-test-'));
    await fs.mkdir(path.join(repo, 'bin'), { recursive: true });
    await fs.writeFile(path.join(repo, 'bin', 'entry.py'), 'print(1)\n');
    await fs.writeFile(path.join(repo, 'bin', 'other.py'), 'print(2)\n');
    await fs.writeFile(path.join(repo, 'bin', '.env'), 'TOKEN=secret\n');
    await fs.writeFile(path.join(repo, 'bin', 'secret.key'), 'secret\n');
    await fs.writeFile(path.join(repo, '.gitignore'), 'bin/\n');
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('only includes exact source paths when the directory traversal rule is present', async () => {
    await fs.writeFile(
      path.join(repo, '.ontoindexignore'),
      '!bin/\n!bin/entry.py\n!bin/*.py\n!bin/.env\n!bin/secret.key\n',
    );

    const included = await loadIncludedBinSourcePaths(repo);
    expect([...included]).toEqual(['bin/entry.py']);
    expect(await explainPathScope(repo, 'bin/entry.py')).toMatchObject({
      included: true,
      reason: 'included-extension',
    });
    expect(await explainPathScope(repo, 'bin/other.py')).toMatchObject({
      included: false,
      reason: 'builtin-ignore',
      matchedPattern: 'bin',
    });
    expect(await explainPathScope(repo, 'bin/.env')).toMatchObject({
      included: false,
      reason: 'builtin-ignore',
    });
    expect(await explainPathScope(repo, 'bin/secret.key')).toMatchObject({
      included: false,
      reason: 'builtin-ignore',
    });
  });

  it('keeps bin excluded when only a wildcard file rule is present', async () => {
    await fs.writeFile(path.join(repo, '.ontoindexignore'), '!bin/\n!bin/*.py\n');

    expect(await loadIncludedBinSourcePaths(repo)).toEqual(new Set());
    expect(await explainPathScope(repo, 'bin/entry.py')).toMatchObject({
      included: false,
      reason: 'builtin-ignore',
    });
  });
});

describe('loadIgnoreRules — error handling', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-err-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('warns on EACCES but does not throw', async () => {
    const gitignorePath = path.join(tmpDir, '.gitignore');
    await fs.writeFile(gitignorePath, 'data/\n');
    await fs.chmod(gitignorePath, 0o000);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await loadIgnoreRules(tmpDir);
    // Should still return (null or partial), not throw
    expect(result).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('.gitignore'));

    warnSpy.mockRestore();
    await fs.chmod(gitignorePath, 0o644);
    await fs.unlink(gitignorePath);
  });
});

describe('loadIgnoreRules — ONTOINDEX_NO_GITIGNORE env var', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-noignore-test-'));
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('skips .gitignore when ONTOINDEX_NO_GITIGNORE is set', async () => {
    await fs.writeFile(path.join(tmpDir, '.gitignore'), 'data/\n');

    const original = process.env.ONTOINDEX_NO_GITIGNORE;
    process.env.ONTOINDEX_NO_GITIGNORE = '1';
    try {
      const ig = await loadIgnoreRules(tmpDir);
      // .gitignore should be skipped — no rules loaded
      expect(ig).toBeNull();
    } finally {
      if (original === undefined) {
        delete process.env.ONTOINDEX_NO_GITIGNORE;
      } else {
        process.env.ONTOINDEX_NO_GITIGNORE = original;
      }
      await fs.unlink(path.join(tmpDir, '.gitignore'));
    }
  });

  it('still reads .ontoindexignore when ONTOINDEX_NO_GITIGNORE is set', async () => {
    await fs.writeFile(path.join(tmpDir, '.ontoindexignore'), 'vendor/\n');

    const original = process.env.ONTOINDEX_NO_GITIGNORE;
    process.env.ONTOINDEX_NO_GITIGNORE = '1';
    try {
      const ig = await loadIgnoreRules(tmpDir);
      expect(ig).not.toBeNull();
      expect(ig!.ignores('vendor/lib.js')).toBe(true);
    } finally {
      if (original === undefined) {
        delete process.env.ONTOINDEX_NO_GITIGNORE;
      } else {
        process.env.ONTOINDEX_NO_GITIGNORE = original;
      }
      await fs.unlink(path.join(tmpDir, '.ontoindexignore'));
    }
  });
});
