export interface CheckOutcome {
  exitCode: number | null;
  signal: string | null;
  handle: string;
}
export function publishCheck(key: string, outcome: CheckOutcome & { repo: string }): Promise<void>;
export function collectChecks(key: string, repo: string): Promise<CheckOutcome[]>;
export type SourceRead = { path: string; sha256: string } & (
  | { startLine?: never; endLine?: never }
  | { startLine: number; endLine: number }
);
export function publishSourceRead(
  key: string,
  source: SourceRead & { repo: string },
): Promise<void>;
export function collectSourceReads(key: string, repo: string): Promise<SourceRead[]>;
