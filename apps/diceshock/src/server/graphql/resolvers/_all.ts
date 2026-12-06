import baseSchema from "../../../../schema.graphql?raw";
import type { ResolverMap } from "../schema";
import { activesResolvers } from "./actives";
import { adminResolvers } from "./admin";
import { articleResolvers } from "./article";
import { authResolvers } from "./auth";
import { globalSearchResolvers } from "./globalSearch";
import { inventoryResolvers } from "./inventory";
import { mahjongResolvers } from "./mahjong";
import { membershipResolvers } from "./membership";
import { notificationResolvers } from "./notifications";
import { ordersResolvers } from "./orders";
import { pointsResolvers } from "./points";
import { preferencesResolvers } from "./preferences";
import { searchHistoryResolvers } from "./searchHistory";
import { subscriptionResolvers } from "./subscriptions";
import { tablesResolvers } from "./tables";
import { trpgResolvers } from "./trpg";
import { trpgMemberResolvers } from "./trpg-member-services";
import { usersResolvers } from "./users";
import { wechatMenuResolvers } from "./wechatMenu";

function mergeResolverMaps(
  ...maps: Record<string, Record<string, unknown>>[]
): ResolverMap {
  const result: Record<string, Record<string, unknown>> = {};
  for (const map of maps) {
    for (const [typeName, fields] of Object.entries(map)) {
      if (!result[typeName]) result[typeName] = {};
      Object.assign(result[typeName], fields);
    }
  }
  return result as ResolverMap;
}

export const ALL_RESOLVERS: ResolverMap = mergeResolverMaps(
  trpgMemberResolvers,
  trpgResolvers,
  activesResolvers as Record<string, Record<string, unknown>>,
  articleResolvers as Record<string, Record<string, unknown>>,
  adminResolvers as Record<string, Record<string, unknown>>,
  authResolvers as Record<string, Record<string, unknown>>,
  mahjongResolvers as Record<string, Record<string, unknown>>,
  membershipResolvers as Record<string, Record<string, unknown>>,
  inventoryResolvers as Record<string, Record<string, unknown>>,
  notificationResolvers as Record<string, Record<string, unknown>>,
  ordersResolvers as Record<string, Record<string, unknown>>,
  pointsResolvers as Record<string, Record<string, unknown>>,
  preferencesResolvers as Record<string, Record<string, unknown>>,
  subscriptionResolvers as Record<string, Record<string, unknown>>,
  tablesResolvers as Record<string, Record<string, unknown>>,
  usersResolvers as Record<string, Record<string, unknown>>,
  wechatMenuResolvers as Record<string, Record<string, unknown>>,
  searchHistoryResolvers as Record<string, Record<string, unknown>>,
  globalSearchResolvers as Record<string, Record<string, unknown>>,
);

export const ALL_TYPEDEFS = baseSchema;
