import { afterEach, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({ services: vi.fn(), footprint: vi.fn() }));
vi.mock('../../src/core/analysis/analysis-services.js', () => ({
  analysisServiceBudgets: mocked.services,
}));
vi.mock('../../src/core/analysis/analysis-memory.js', () => ({
  analysisMemoryLimit: () => 2048,
  macProcessTreeFootprint: mocked.footprint,
}));
import { monitorAnalysisMemory } from '../../src/core/analysis/analysis-resource-monitor.js';

describe('shared analysis memory monitor', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  it('counts the analysis root and registered services against the smallest budget', async () => {
    vi.useFakeTimers();
    mocked.services.mockResolvedValue({ pids: [22, 33], budget: 1024 });
    mocked.footprint.mockResolvedValue(1025);
    const exceeded = vi.fn();
    const failure = vi.fn();
    const stop = monitorAnalysisMemory(11, exceeded, failure);
    await vi.advanceTimersByTimeAsync(500);
    expect(mocked.footprint).toHaveBeenCalledWith([11, 22, 33]);
    expect(exceeded).toHaveBeenCalledWith(1025, 1024);
    expect(failure).not.toHaveBeenCalled();
    stop();
  });
  it('fails closed when the service list cannot be verified', async () => {
    vi.useFakeTimers();
    const error = new Error('identity unavailable');
    mocked.services.mockRejectedValue(error);
    const failure = vi.fn();
    const stop = monitorAnalysisMemory(11, vi.fn(), failure);
    await vi.advanceTimersByTimeAsync(500);
    expect(failure).toHaveBeenCalledWith(error);
    stop();
  });
});
