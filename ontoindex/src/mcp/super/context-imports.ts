import { executeParameterized } from '../../core/lbug/pool-adapter.js';

/** Load a bounded set of indexed file imports in one parameterized query. */
export async function loadImportEdges(
  repoId: string,
  paths: string[],
): Promise<Array<{ from: string; to: string }>> {
  if (!paths.length) return [];
  const rows = await executeParameterized(
    repoId,
    `MATCH (source:File)-[:CodeRelation {type: 'IMPORTS'}]->(target:File)
     WHERE source.filePath IN $paths
     RETURN source.filePath AS fromPath, target.filePath AS toPath ORDER BY fromPath, toPath LIMIT 24`,
    { paths: paths.slice(0, 3) },
  );
  return (rows as Array<Record<string, unknown>>).flatMap((row) =>
    typeof row.fromPath === 'string' && typeof row.toPath === 'string'
      ? [{ from: row.fromPath, to: row.toPath }]
      : [],
  );
}
