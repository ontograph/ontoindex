import { exportSnapshot } from './snapshot.mjs';
import { runLifecycle } from './lifecycle.mjs';
import { summarizeAttempts } from './attempt-metrics.mjs';

// Agent and QA adapters own execution and the isolation of hidden tests.
export async function runComparisonTask({
  source,
  revision,
  destination,
  arm,
  cohort,
  run,
  publicQA,
  hiddenQA,
}) {
  if (
    typeof arm !== 'string' ||
    !arm ||
    typeof cohort !== 'string' ||
    !cohort ||
    [run, publicQA, hiddenQA].some((fn) => typeof fn !== 'function')
  )
    throw Error('Expected arm, cohort and adapter callbacks');
  const snapshot = await exportSnapshot(source, revision, destination);
  const lifecycle = await runLifecycle({
    run: (args) => run({ ...args, repo: destination, snapshot }),
    publicQA: (args) => publicQA({ ...args, repo: destination, snapshot }),
    hiddenQA: (args) => hiddenQA({ ...args, snapshot }),
  });
  const rows = lifecycle.attempts.map((attempt, i) => ({
    arm,
    cohort,
    accepted: lifecycle.publicChecks[i].passed && lifecycle.hiddenChecks[i].passed,
    partial: attempt.partial ?? null,
    tokens: attempt.tokens ?? null,
    cost: attempt.cost ?? null,
    calls: attempt.calls ?? null,
    errors: attempt.errors ?? null,
  }));
  const totals = summarizeAttempts(rows)[0];
  return {
    snapshot,
    ...lifecycle,
    first: rows[0],
    final: rows.at(-1),
    totals: { ...totals, tokensPerAcceptedDecision: rows.at(-1).accepted ? totals.tokens : null },
  };
}
