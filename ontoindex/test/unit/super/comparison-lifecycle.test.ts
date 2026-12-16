import { expect, it } from 'vitest';
import { runLifecycle } from '../../../scripts/comparison/lifecycle.mjs';

it('runs hidden checks for saved attempts only after feedback ends', async () => {
  const events: string[] = [];
  const result = await runLifecycle({
    run: async ({ phase, feedback }: any) => {
      events.push(`run:${phase}:${feedback ?? ''}`);
      return { patch: phase };
    },
    publicQA: async ({ attempt }: any) => {
      events.push(`public:${attempt}`);
      return { passed: false, feedback: 'public failure' };
    },
    hiddenQA: async ({ attempt, result }: any) => {
      events.push(`hidden:${attempt}:${result.patch}`);
      return { passed: attempt === 2 };
    },
  });
  expect(events).toEqual([
    'run:initial:',
    'public:1',
    'run:feedback:public failure',
    'public:2',
    'hidden:1:initial',
    'hidden:2:feedback',
  ]);
  expect(result.hiddenChecks.map((x: any) => x.passed)).toEqual([false, true]);
});

it('does not request feedback after public QA passes', async () => {
  const result = await runLifecycle({
    run: async () => ({ patch: 'one' }),
    publicQA: async () => ({ passed: true, feedback: '' }),
    hiddenQA: async () => ({ passed: true }),
  });
  expect(result.attempts).toHaveLength(1);
  expect(result.hiddenChecks).toHaveLength(1);
});
