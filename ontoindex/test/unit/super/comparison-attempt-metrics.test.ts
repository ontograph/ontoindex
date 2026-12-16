import { expect, it } from 'vitest';
import { summarizeAttempts } from '../../../scripts/comparison/attempt-metrics.mjs';

it('keeps cohorts separate and charges unsuccessful attempts to accepted solutions', () => {
  expect(
    summarizeAttempts([
      {
        arm: 'a',
        cohort: 'holdout',
        accepted: false,
        partial: true,
        tokens: 100,
        cost: 1,
        calls: 5,
        errors: 1,
      },
      {
        arm: 'a',
        cohort: 'holdout',
        accepted: true,
        partial: false,
        tokens: 300,
        cost: 2,
        calls: 15,
        errors: 1,
      },
      {
        arm: 'a',
        cohort: 'regression',
        accepted: false,
        partial: false,
        tokens: null,
        cost: null,
        calls: null,
        errors: null,
      },
    ]),
  ).toEqual([
    {
      arm: 'a',
      cohort: 'holdout',
      attempts: 2,
      accepted: 1,
      evaluated: 2,
      partial: 1,
      partialKnown: 2,
      tokens: 400,
      cost: 3,
      tokensPerAccepted: 400,
      calls: 20,
      errors: 2,
      errorsPer100Calls: 10,
    },
    {
      arm: 'a',
      cohort: 'regression',
      attempts: 1,
      accepted: 0,
      evaluated: 1,
      partial: 0,
      partialKnown: 1,
      tokens: null,
      cost: null,
      tokensPerAccepted: null,
      calls: null,
      errors: null,
      errorsPer100Calls: null,
    },
  ]);
});

it('does not report cost per accepted solution while a verdict is unknown', () => {
  const rows = [true, null].map((accepted) => ({
    arm: 'a',
    cohort: 'holdout',
    accepted,
    partial: false,
    tokens: 10,
    cost: 1,
    calls: 1,
    errors: 0,
  }));
  expect(summarizeAttempts(rows)[0]).toMatchObject({
    accepted: 1,
    evaluated: 1,
    tokensPerAccepted: null,
  });
});
