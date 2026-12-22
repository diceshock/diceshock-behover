import {
  MarkAllNotificationsReadDocument,
  MarkNotificationsReadDocument,
  MyNotificationsDocument,
  type MyNotificationsQuery,
  NotificationUnreadCountDocument,
} from "../../graphql/__generated__/operations";
import { graphql, token } from "../../services/client";
import { definePage } from "../../utils/page";

type NotificationItem = MyNotificationsQuery["myNotifications"][number];
type NotificationCard = NotificationItem & { createdAtText: string };

function timeText(iso: string): string {
  const date = new Date(Date.parse(iso) + 28800000);
  const text = date.toISOString();
  return `${text.slice(5, 10)} ${text.slice(11, 16)}`;
}

definePage({
  data: {
    items: [] as NotificationCard[],
    unread: 0,
    hasMore: false,
    loggedIn: false,
  },
  clearSession() {
    if (this.disposed) return;
    this.setData({
      loggedIn: false,
      items: [],
      unread: 0,
      hasMore: false,
      error: "登录已过期，请重新登录",
    });
  },
  onShow() {
    const loggedIn = !!token();
    this.setData({ loggedIn, items: [] });
    if (loggedIn) this.reload();
  },
  onPullDownRefresh() {
    this.reload().finally(() => wx.stopPullDownRefresh());
  },
  reload() {
    return this.run(async () => {
      const [{ myNotifications }, { notificationUnreadCount }] =
        await Promise.all([
          graphql(MyNotificationsDocument, { offset: 0, limit: 20 }),
          graphql(NotificationUnreadCountDocument),
        ]);
      if (!this.disposed)
        this.setData({
          items: myNotifications.map((item) => ({
            ...item,
            createdAtText: timeText(item.createdAt),
          })),
          unread: notificationUnreadCount,
          hasMore: myNotifications.length === 20,
        });
    });
  },
  more() {
    return this.run(async () => {
      const { myNotifications } = await graphql(MyNotificationsDocument, {
        offset: this.data.items.length,
        limit: 20,
      });
      if (!this.disposed)
        this.setData({
          items: [
            ...this.data.items,
            ...myNotifications.map((item) => ({
              ...item,
              createdAtText: timeText(item.createdAt),
            })),
          ],
          hasMore: myNotifications.length === 20,
        });
    });
  },
  async open(
    e: WechatMiniprogram.TouchEvent<
      object,
      object,
      { id: string; link?: string; read?: boolean }
    >,
  ) {
    const { id, link, read } = e.currentTarget.dataset;
    if (!read) {
      await graphql(MarkNotificationsReadDocument, { ids: [id] }).catch(
        () => {},
      );
      this.setData({
        items: this.data.items.map((item) =>
          item.id === id ? { ...item, readAt: new Date().toISOString() } : item,
        ),
        unread: Math.max(0, this.data.unread - 1),
      });
    }
    if (link?.startsWith("/pages/")) wx.navigateTo({ url: link });
  },
  readAll() {
    return this.run(async () => {
      await graphql(MarkAllNotificationsReadDocument);
      this.setData({
        items: this.data.items.map((item) => ({
          ...item,
          readAt: item.readAt ?? new Date().toISOString(),
        })),
        unread: 0,
      });
    });
  },
  login() {
    wx.navigateTo({ url: "/pages/login/index" });
  },
});
