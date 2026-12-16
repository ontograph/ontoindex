// The caller must keep hidden tests and their outputs inaccessible to run().
export async function runLifecycle({ run, publicQA, hiddenQA }) {
  if ([run, publicQA, hiddenQA].some((fn) => typeof fn !== 'function'))
    throw Error('Expected run, publicQA and hiddenQA callbacks');
  const attempts = [];
  const publicChecks = [];
  async function attempt(phase, feedback) {
    const result = await run({ phase, feedback });
    if (typeof result?.patch !== 'string') throw Error('Each attempt requires a saved patch');
    attempts.push(structuredClone(result));
  }
  await attempt('initial', null);
  let check = await publicQA({ attempt: 1 });
  if (typeof check?.passed !== 'boolean' || typeof check?.feedback !== 'string')
    throw Error('Invalid public QA result');
  publicChecks.push(check);
  if (!check.passed) {
    await attempt('feedback', check.feedback.slice(0, 32768));
    check = await publicQA({ attempt: 2 });
    if (typeof check?.passed !== 'boolean' || typeof check?.feedback !== 'string')
      throw Error('Invalid public QA result');
    publicChecks.push(check);
  }
  const hiddenChecks = [];
  for (let i = 0; i < attempts.length; i++) {
    const hiddenCheck = await hiddenQA({ attempt: i + 1, result: structuredClone(attempts[i]) });
    if (typeof hiddenCheck?.passed !== 'boolean') throw Error('Invalid hidden QA result');
    hiddenChecks.push(hiddenCheck);
  }
  return { attempts, publicChecks, hiddenChecks };
}
