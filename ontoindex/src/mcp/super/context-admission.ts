import { AsyncLocalStorage } from 'node:async_hooks';

const sourceOnlyProbe = new AsyncLocalStorage<boolean>();

export class ContextGraphRequired extends Error {}

export function probingContextSource(): boolean {
  return sourceOnlyProbe.getStore() === true;
}

export function withContextSourceOnlyProbe<T>(operation: () => Promise<T>): Promise<T> {
  return sourceOnlyProbe.run(true, operation);
}

export function requireContextGraphIfProbing(): void {
  if (sourceOnlyProbe.getStore()) throw new ContextGraphRequired();
}
