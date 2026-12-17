/**
 * Single source of truth for subscription channel names. The SSE transport,
 * normal Subscription resolvers and publisher must all use these rules.
 */
export function tryGetSubscriptionArg(
  args: Record<string, unknown>,
  names: string[],
): string | null {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function requiredArg(args: Record<string, unknown>, names: string[]): string {
  const value = tryGetSubscriptionArg(args, names);
  if (!value) throw new Error(`Missing argument: ${names.join(" or ")}`);
  return value;
}

export function resolveSubscriptionChannel(
  fieldName: string,
  args: Record<string, unknown>,
): string {
  switch (fieldName) {
    case "seatUpdated":
      return `seat:${requiredArg(args, ["code", "tableCode"])}`;
    case "activeParticipantsChanged":
      return `active:${requiredArg(args, ["activeId"])}`;
    case "notificationReceived":
      return `user:${requiredArg(args, ["userId"])}`;
    case "leaderboardUpdated":
      return `leaderboard:${requiredArg(args, ["category"])}`;
    case "orderStatusChanged": {
      const orderId = tryGetSubscriptionArg(args, ["orderId"]);
      if (orderId) return `order:${orderId}`;
      const tableId = tryGetSubscriptionArg(args, ["tableId"]);
      if (tableId) return `order-table:${tableId}`;
      const storeId = tryGetSubscriptionArg(args, ["storeId"]);
      if (storeId) return `order-store:${storeId}`;
      return "order:all";
    }
    default:
      throw new Error(`Unsupported subscription field: ${fieldName}`);
  }
}
