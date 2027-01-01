import { describe, expect, it } from 'vitest';
import { manualReminderTimes } from './manual-reminder-schedule';

const requested = new Date('2026-11-26T12:00:00Z');

describe('manual payment reminder scheduling', () => {
  it('schedules reminders one and four hours after the request', () => {
    expect(manualReminderTimes(requested, requested).map((d) => d.toISOString())).toEqual([
      '2026-11-26T13:00:00.000Z',
      '2026-11-26T16:00:00.000Z',
    ]);
  });

  it('moves a late reminder to fifteen minutes before the session ends', () => {
    const lastMessage = new Date('2026-11-25T15:00:00Z');
    expect(manualReminderTimes(requested, lastMessage).map((d) => d.toISOString())).toEqual([
      '2026-11-26T13:00:00.000Z',
      '2026-11-26T14:45:00.000Z',
    ]);
  });

  it('combines reminders that move to the same cutoff', () => {
    const lastMessage = new Date('2026-11-25T12:45:00Z');
    expect(manualReminderTimes(requested, lastMessage).map((d) => d.toISOString())).toEqual([
      '2026-11-26T12:30:00.000Z',
    ]);
  });

  it('skips reminders if fewer than fifteen minutes remain', () => {
    expect(manualReminderTimes(requested, new Date('2026-11-25T12:14:00Z'))).toEqual([]);
  });

  it('supports one reminder and adjusts when a customer extends the window', () => {
    expect(manualReminderTimes(requested, requested, 1).map((d) => d.toISOString())).toEqual([
      '2026-11-26T13:00:00.000Z',
    ]);
    const extended = manualReminderTimes(requested, new Date('2026-11-26T12:30:00Z'));
    expect(extended[1].toISOString()).toBe('2026-11-26T16:00:00.000Z');
  });
});
