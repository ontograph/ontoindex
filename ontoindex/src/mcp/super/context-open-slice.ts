export function compactOpenSlice(params: Record<string, unknown>): boolean {
  return (
    process.env.ONTOINDEX_TASK_DEDUP === '1' &&
    params.action === 'read' &&
    params.api_version !== 1 &&
    typeof params.task_id === 'string' &&
    !!params.task_id &&
    [undefined, 'auto', 'slice'].includes(params.format as string | undefined) &&
    params.start_line !== undefined &&
    params.end_line === undefined &&
    params.budget_bytes === undefined &&
    params.token_budget === undefined &&
    !params.cursor &&
    !params.anchored &&
    !params.force_read &&
    !params.track_reads &&
    !params.known_read_receipt
  );
}
