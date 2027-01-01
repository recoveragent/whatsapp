/** Plan up to two unpaid reminders against the current WhatsApp service window. */
export function manualReminderTimes(
  requestedAt: Date,
  lastCustomerMessageAt: Date,
  reminderCount = 2
): Date[] {
  const requested = requestedAt.getTime();
  const lastMessage = lastCustomerMessageAt.getTime();
  if (!Number.isFinite(requested) || !Number.isFinite(lastMessage)) return [];

  const sessionEnd = lastMessage + 24 * 60 * 60_000;
  const cutoff = sessionEnd - 15 * 60_000;
  if (cutoff <= requested) return [];

  const count = Number.isFinite(reminderCount)
    ? Math.max(0, Math.min(2, Math.floor(reminderCount)))
    : 0;
  const scheduled = [60, 240].slice(0, count).map((minutes) =>
    Math.min(requested + minutes * 60_000, cutoff)
  );
  // Two reminders moved to the same cutoff must become one message.
  return [...new Set(scheduled)].map((time) => new Date(time));
}
