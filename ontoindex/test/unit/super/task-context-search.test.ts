import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchTaskFiles, taskSearchTerms } from '../../../src/mcp/super/task-context-search.js';

const calls = vi.hoisted(() => ({ args: [] as string[][], delay: false }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    execFile: ((
      file: string,
      args: string[],
      options: object,
      callback: (...values: unknown[]) => void,
    ) => {
      calls.args.push([...args]);
      return original.execFile(file, args, options, (...values: unknown[]) => {
        const finish = () => callback(values[0], { stdout: values[1], stderr: values[2] });
        if (calls.delay) setTimeout(finish, 20);
        else finish();
      });
    }) as typeof original.execFile,
  };
});

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('task context lexical retrieval', () => {
  it('preserves ranked matches and source windows when a large file triggers bounded line search', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-large-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'payment.ts'),
      'export function paymentHandler() {\n  return "payment refund";\n}\n',
    );
    await fs.writeFile(path.join(root, 'large.txt'), 'unrelated\n');
    const before = await searchTaskFiles(root, 'payment refund');
    await fs.writeFile(path.join(root, 'large.txt'), 'unrelated\n'.repeat(500_000));
    const workspace = await searchTaskFiles(root, 'payment refund');
    expect(workspace.files).toEqual(before.files);
    expect(workspace.window).toEqual(before.window);
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture'],
      { cwd: root },
    );
    const committed = await searchTaskFiles(root, 'payment refund', 'HEAD');
    expect(committed.files).toEqual(before.files);
    expect(committed.window).toEqual(before.window);
  });
  it('keeps matches inside large files in the candidate set', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-large-match-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(
      path.join(root, 'large.ts'),
      'unrelated\n'.repeat(500_000) + 'export function rarePayment() { return "refund"; }\n',
    );
    const result = await searchTaskFiles(root, 'rarePayment refund');
    expect(result.files[0]?.path).toBe('large.ts');
    expect(result.files[0]?.contentTerms).toEqual(
      expect.arrayContaining(['rare', 'payment', 'refund']),
    );
  });
  it('prefers a matching file name over the same match in a directory name', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-basename-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'invoice'));
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'invoice', 'other.ts'), 'export const value = 1;\n');
    await fs.writeFile(path.join(root, 'src', 'invoice.ts'), 'export const value = 1;\n');
    const result = await searchTaskFiles(root, 'invoice');
    expect(result.files[0]?.path).toBe('src/invoice.ts');
  });
  it('ranks an exact identifier above incidental stem matches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-ident-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'docs'));
    await fs.writeFile(
      path.join(root, 'src', 'worker.ts'),
      'export function PaymentHandler() {}\n',
    );
    await fs.writeFile(path.join(root, 'docs', 'guide.md'), 'payment handler payment handler\n');
    const result = await searchTaskFiles(root, 'PaymentHandler');
    expect(result.files[0]?.path).toBe('src/worker.ts');
  });
  it('splits identifiers and removes common prose in English and Russian', () => {
    expect(taskSearchTerms('Как найти PaymentHandler для теста payment?')).toEqual([
      'найти',
      'payment',
      'handler',
      'теста',
    ]);
    expect(taskSearchTerms('Git QA configuration')).toEqual(['git', 'qa', 'configuration']);
    expect(taskSearchTerms('HTTPRequestHandler')).toEqual(['http', 'request', 'handler']);
  });

  it('reserves terms for identifiers later in a long description', () => {
    const terms = taskSearchTerms(
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform vector NewSettlementEngine',
    );
    expect(terms).toHaveLength(20);
    expect(terms).toEqual(expect.arrayContaining(['new', 'settlement', 'engine']));
  });

  it('covers the tail of a long description without identifiers', () => {
    const terms = taskSearchTerms(
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform vector zirconium thermostat',
    );
    expect(terms).toHaveLength(20);
    expect(terms).toEqual(expect.arrayContaining(['zirconium', 'thermostat']));
  });

  it('ranks a specific tail match ahead of a generic match in a long description', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-tail-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(path.join(root, 'src', 'generic.ts'), 'export const alpha = 1;\n');
    await fs.writeFile(
      path.join(root, 'src', 'zirconium-thermostat.ts'),
      'export const zirconium = thermostat;\n',
    );
    const result = await searchTaskFiles(
      root,
      'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform vector zirconium thermostat',
    );
    expect(result.files[0]?.path).toBe('src/zirconium-thermostat.ts');
  });

  it('finds English programming identifiers from Russian concepts without embeddings', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-language-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.mkdir(path.join(root, 'src'));
    await fs.writeFile(
      path.join(root, 'src', 'request-handler.ts'),
      'export function handleRequest() {}\n',
    );
    await fs.writeFile(
      path.join(root, 'src', 'unrelated.ts'),
      'export function renderScreen() {}\n',
    );
    const result = await searchTaskFiles(root, 'обработка запроса');
    expect(result.files[0]?.path).toBe('src/request-handler.ts');
    expect(result.terms).toEqual(expect.arrayContaining(['handle', 'request']));
  });

  it('finds source and independent tests, honors path filtering and the selected commit', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-'));
    roots.push(root);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'fixture@example.com');
    git('config', 'user.name', 'Fixture');
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'tests'));
    await fs.writeFile(
      path.join(root, 'src', 'payment-handler.ts'),
      'export const payment = "invoice";\n',
    );
    await fs.writeFile(
      path.join(root, 'tests', 'payment.spec.ts'),
      'test("invoice payment", () => {});\n',
    );
    await fs.writeFile(
      path.join(root, 'src', 'InvoiceEngine.ts'),
      'export const transaction = 1;\n',
    );
    await fs.writeFile(
      path.join(root, 'tests', 'reference.spec.ts'),
      'test("InvoiceEngine", () => {});\n',
    );
    await fs.writeFile(path.join(root, '.env'), 'payment invoice\n');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    await fs.writeFile(
      path.join(root, 'src', 'payment-handler.ts'),
      'export const payment = "refund";\n',
    );
    await fs.writeFile(
      path.join(root, 'tests', 'refund.spec.ts'),
      'test("refund payment", () => {});\n',
    );
    const safe = (file: string) => file !== '.env';
    const workspace = await searchTaskFiles(root, 'payment refund', undefined, safe);
    expect(
      workspace.files.find((row) => row.path === 'src/payment-handler.ts')?.contentTerms,
    ).toContain('refund');
    expect(workspace.tests.some((row) => row.path === 'tests/refund.spec.ts')).toBe(true);
    const related = await searchTaskFiles(root, 'transaction');
    expect(related.tests.find((row) => row.path === 'tests/reference.spec.ts')?.relatedSource).toBe(
      'InvoiceEngine',
    );
    expect([...workspace.files, ...workspace.tests].some((row) => row.path === '.env')).toBe(false);
    const committed = await searchTaskFiles(root, 'payment refund', commit, safe);
    expect(
      committed.files.find((row) => row.path === 'src/payment-handler.ts')?.contentTerms,
    ).not.toContain('refund');
    expect(committed.tests.some((row) => row.path === 'tests/refund.spec.ts')).toBe(false);
    expect(committed.warnings).toEqual([]);
    await fs.rm(path.join(root, 'src', 'payment-handler.ts'));
    const deleted = await searchTaskFiles(root, 'payment');
    expect(deleted.files.some((row) => row.path === 'src/payment-handler.ts')).toBe(false);
  });

  it('shares identical running commands and stems without retaining workspace results', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-reuse-'));
    roots.push(root);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    await fs.mkdir(path.join(root, 'src'));
    await fs.mkdir(path.join(root, 'tests'));
    await fs.writeFile(path.join(root, 'src', 'paymen.ts'), 'payment payments\n');
    await fs.writeFile(path.join(root, 'tests', 'other.test.ts'), 'paymen\n');
    calls.args = [];
    calls.delay = true;
    try {
      const [first, second] = await Promise.all([
        searchTaskFiles(root, 'payment payments', undefined, (file) => !file.startsWith('tests/')),
        searchTaskFiles(root, 'payment payments other'),
      ]);
      expect(first.files[0]?.contentTerms).toEqual(['payment', 'payments']);
      expect(first.tests).toEqual([]);
      expect(second.tests.some((row) => row.path === 'tests/other.test.ts')).toBe(true);
      expect(calls.args.filter((args) => args[0] === 'rev-parse')).toHaveLength(1);
      expect(
        calls.args.filter((args) => args[0] === 'ls-files' && args.includes('-co')),
      ).toHaveLength(1);
      expect(
        calls.args.filter((args) => args[0] === 'ls-files' && args.includes('--deleted')),
      ).toHaveLength(1);
      expect(
        calls.args.filter(
          (args) =>
            args[0] === 'grep' && args.includes('-l') && args[args.indexOf('-e') + 1] === 'paymen',
        ),
      ).toHaveLength(1);
      await fs.writeFile(path.join(root, 'src', 'paymen.ts'), 'changed\n');
      await fs.writeFile(path.join(root, 'src', 'new.ts'), 'payment\n');
      const updated = await searchTaskFiles(root, 'payment');
      expect(updated.files.find((row) => row.path === 'src/paymen.ts')?.contentTerms).toEqual([]);
      expect(updated.files.find((row) => row.path === 'src/new.ts')?.contentTerms).toContain(
        'payment',
      );
      expect(
        calls.args.filter(
          (args) =>
            args[0] === 'grep' && args.includes('-l') && args[args.indexOf('-e') + 1] === 'paymen',
        ),
      ).toHaveLength(2);
    } finally {
      calls.delay = false;
    }
  });
  it('attributes overlapping needles in one Git search and falls back for binary matches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-search-batch-'));
    roots.push(root);
    execFileSync('git', ['init', '-q'], { cwd: root });
    await fs.writeFile(path.join(root, 'one.ts'), 'PAYMENT handler\n');
    await fs.writeFile(path.join(root, 'two.ts'), 'handler alone\n');
    calls.args = [];
    const result = await searchTaskFiles(root, 'payment handler');
    expect(result.files.find((f) => f.path === 'one.ts')?.contentTerms).toEqual([
      'payment',
      'handler',
    ]);
    expect(result.files.find((f) => f.path === 'two.ts')?.contentTerms).toEqual(['handler']);
    expect(calls.args.filter((args) => args[0] === 'grep' && args.includes('-n'))).toHaveLength(1);
    expect(
      calls.args.filter(
        (args) =>
          args[0] === 'grep' &&
          args.includes('-l') &&
          ['paymen', 'handle'].includes(args[args.indexOf('-e') + 1]),
      ),
    ).toHaveLength(0);
    await fs.writeFile(path.join(root, 'binary.bin'), Buffer.from('payment\0handler'));
    const binary = await searchTaskFiles(root, 'payment handler');
    expect(binary.files.find((f) => f.path === 'binary.bin')?.contentTerms).toEqual([
      'payment',
      'handler',
    ]);
  });
});
