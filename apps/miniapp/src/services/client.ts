import { apiOrigin } from "../config";
import type { TypedDocumentString } from "../graphql/__generated__/operations";

const tokenKey = "diceshock-miniapp-session";

interface GraphQLErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

interface ResponseBody {
  data?: unknown;
  message?: string;
  errors?: (GraphQLErrorEntry | string)[];
}

export const token = (): string => wx.getStorageSync<string>(tokenKey);
export const saveToken = (value: string) => wx.setStorageSync(tokenKey, value);
export const clearToken = () => wx.removeStorageSync(tokenKey);

type SessionExpiredListener = () => void;
const sessionExpiredListeners = new Set<SessionExpiredListener>();

/** Subscribe to an authoritative HTTP 401/GraphQL UNAUTHORIZED invalidation. */
export function onSessionExpired(listener: SessionExpiredListener) {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

export function expireSession() {
  clearToken();
  for (const listener of [...sessionExpiredListeners]) {
    try {
      listener();
    } catch {
      // One page's cleanup must not prevent other pages from clearing state.
    }
  }
}

/** Absolute media URL for avatars and other /cdn assets served by the Worker. */
export const mediaUrl = (url: string | null | undefined): string =>
  url?.startsWith("/") ? apiOrigin + url : (url ?? "");

export function uploadAvatar(filePath: string): Promise<string> {
  const sessionToken = token();
  return new Promise((resolve, reject) =>
    wx.uploadFile({
      url: `${apiOrigin}/api/miniapp/avatar`,
      filePath,
      name: "file",
      header: { Authorization: `Bearer ${sessionToken}` },
      success(result) {
        if (result.statusCode === 401) {
          if (token() === sessionToken) expireSession();
          return reject(new Error("登录已过期，请重新登录"));
        }
        let body: { url?: string; error?: string; message?: string } = {};
        try {
          body = JSON.parse(result.data);
        } catch {
          return reject(new Error("头像上传失败，请重试"));
        }
        if (result.statusCode < 200 || result.statusCode >= 300 || !body.url)
          return reject(
            new Error(body.error || body.message || "头像上传失败，请重试"),
          );
        resolve(mediaUrl(body.url));
      },
      fail: () => reject(new Error("网络连接失败，请重试")),
    }),
  );
}

function request<T>(path: string, data: object): Promise<T> {
  const sessionToken = token();
  return new Promise((resolve, reject) =>
    wx.request<ResponseBody>({
      url: apiOrigin + path,
      method: "POST",
      data,
      timeout: 12000,
      header: {
        "Content-Type": "application/json",
        ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
      },
      success(result) {
        const body = typeof result.data === "object" ? result.data : undefined;
        if (result.statusCode === 401) {
          if (token() === sessionToken) expireSession();
          return reject(new Error(body?.message || "登录已过期，请重新登录"));
        }
        const errors = body?.errors ?? [];
        if (
          errors.some(
            (e) =>
              typeof e !== "string" && e.extensions?.code === "UNAUTHORIZED",
          )
        ) {
          if (token() === sessionToken) expireSession();
          return reject(new Error("登录已过期，请重新登录"));
        }
        if (errors.length)
          return reject(
            new Error(
              errors
                .map((e) => (typeof e === "string" ? e : e.message))
                .join("；"),
            ),
          );
        if (result.statusCode < 200 || result.statusCode >= 300)
          return reject(new Error(body?.message || "请求失败，请稍后重试"));
        resolve(body as T);
      },
      fail: () => reject(new Error("网络连接失败，请重试")),
    }),
  );
}

export async function graphql<TResult, TVariables>(
  document: TypedDocumentString<TResult, TVariables>,
  ...[variables]: TVariables extends Record<string, never>
    ? []
    : [variables: TVariables]
): Promise<TResult> {
  const body = await request<{ data: TResult }>("/graphql", {
    query: document.toString(),
    variables: variables ?? {},
  });
  return body.data;
}

export interface AuthResult {
  accessToken?: string;
}

export const qrConfirm = async (qrId: string) => {
  const result = await request<{
    ok: boolean;
    role?: string;
    message?: string;
  }>("/api/qr-login/confirm", { qrId });
  if (result.ok !== true)
    throw new Error(result.message || "扫码确认失败，请重试");
  return result;
};

export const auth = (
  action: "login" | "verify" | "logout",
  data: Record<string, unknown> = {},
) => request<AuthResult>(`/api/miniapp/${action}`, data);
