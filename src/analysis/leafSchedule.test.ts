import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PEC_LEAF_ON_END,
  DEFAULT_PEC_LEAF_ON_START,
  getLocalMonthDay,
  resolveLeafState,
} from './leafSchedule';

describe('leafSchedule', () => {
  it('applies default PEC May 20 to Oct 20 leaf-on boundaries inclusively', () => {
    expect(DEFAULT_PEC_LEAF_ON_START).toBe('05-20');
    expect(DEFAULT_PEC_LEAF_ON_END).toBe('10-20');

    expect(resolveLeafState('2026-05-19T16:00:00Z', 'America/Toronto')).toBe('off');
    expect(resolveLeafState('2026-05-20T16:00:00Z', 'America/Toronto')).toBe('on');
    expect(resolveLeafState('2026-07-15T16:00:00Z', 'America/Toronto')).toBe('on');
    expect(resolveLeafState('2026-10-20T16:00:00Z', 'America/Toronto')).toBe('on');
    expect(resolveLeafState('2026-10-21T16:00:00Z', 'America/Toronto')).toBe('off');
  });

  it('uses local civil date in spot.tz across UTC midnight boundaries', () => {
    // 2026-05-20T02:00:00Z is 2026-05-19 22:00 EDT in America/Toronto -> off
    expect(getLocalMonthDay('2026-05-20T02:00:00Z', 'America/Toronto')).toBe('05-19');
    expect(resolveLeafState('2026-05-20T02:00:00Z', 'America/Toronto')).toBe('off');

    // 2026-05-20T05:00:00Z is 2026-05-20 01:00 EDT in America/Toronto -> on
    expect(getLocalMonthDay('2026-05-20T05:00:00Z', 'America/Toronto')).toBe('05-20');
    expect(resolveLeafState('2026-05-20T05:00:00Z', 'America/Toronto')).toBe('on');
  });

  it('supports always-on, always-off, and wrap-around custom schedules', () => {
    expect(
      resolveLeafState('2026-01-15T17:00:00Z', 'America/Toronto', {
        mode: 'always-on',
      }),
    ).toBe('on');
    expect(
      resolveLeafState('2026-07-15T17:00:00Z', 'America/Toronto', {
        mode: 'always-off',
      }),
    ).toBe('off');

    // Southern-hemisphere leaf-on window Nov 01 .. Apr 01
    const southern = {
      mode: 'custom' as const,
      leafOnStartMmDd: '11-01',
      leafOnEndMmDd: '04-01',
    };
    expect(resolveLeafState('2026-12-15T12:00:00Z', 'Australia/Sydney', southern)).toBe('on');
    expect(resolveLeafState('2026-07-15T12:00:00Z', 'Australia/Sydney', southern)).toBe('off');
  });
});
