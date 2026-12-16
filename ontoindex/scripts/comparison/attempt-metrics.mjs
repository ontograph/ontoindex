// Rows are engine independent. Missing measurements remain null, not zero.
export function summarizeAttempts(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (
      !row ||
      typeof row.arm !== 'string' ||
      typeof row.cohort !== 'string' ||
      ![true, false, null].includes(row.accepted) ||
      ![true, false, null].includes(row.partial)
    )
      throw Error('Each attempt requires arm, cohort, accepted and partial');
    const key = JSON.stringify([row.arm, row.cohort]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const sum = (items, field) =>
    items.every((x) => Number.isFinite(x[field]) && x[field] >= 0)
      ? items.reduce((total, x) => total + x[field], 0)
      : null;
  return [...groups.values()].map((items) => {
    const accepted = items.filter((x) => x.accepted === true).length;
    const evaluated = items.filter((x) => x.accepted !== null).length;
    const tokens = sum(items, 'tokens');
    const calls = sum(items, 'calls');
    const errors = sum(items, 'errors');
    return {
      arm: items[0].arm,
      cohort: items[0].cohort,
      attempts: items.length,
      accepted,
      evaluated,
      partial: items.filter((x) => x.partial === true).length,
      partialKnown: items.filter((x) => x.partial !== null).length,
      tokens,
      cost: sum(items, 'cost'),
      tokensPerAccepted:
        tokens !== null && accepted && evaluated === items.length ? tokens / accepted : null,
      calls,
      errors,
      errorsPer100Calls: calls !== null && errors !== null && calls ? (errors * 100) / calls : null,
    };
  });
}
