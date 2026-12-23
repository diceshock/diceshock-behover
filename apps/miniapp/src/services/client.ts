import { apiOrigin } from "../config";
import type { TypedDocumentString } from "../graphql/__generated__/operations";

const tokenKey = __SESSION_STORAGE_KEY__;

interface GraphQLErrorEntry {
  message?: string;
  extensions?: { code?: string };
}

interface ResponseBody {
  data?: unknown;
  message?: string;
  errors?: (GraphQLErrorEntry | string)[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validMessage(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseResponseBody(data: unknown): Record<string, unknown> | null {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return isRecord(value) ? value : null;
}

let invalidatedToken: string | null = null;
let loginAttemptSeq = 0;
let sessionMarkerToken = "";
let sessionMarkerValue = "";
const storedToken = (): string => wx.getStorageSync<string>(tokenKey);

export const token = (): string => {
  const value = storedToken();
  if (invalidatedToken !== null && value !== invalidatedToken)
    invalidatedToken = null;
  return value === invalidatedToken ? "" : value;
};
export const saveToken = (value: string) => {
  wx.setStorageSync(tokenKey, value);
  invalidatedToken = null;
  sessionMarkerToken = "";
  sessionMarkerValue = "";
  loginAttemptSeq += 1;
};

function invalidateStoredToken() {
  const expiringToken = storedToken();
  try {
    wx.removeStorageSync(tokenKey);
  } catch {
    // Storage deletion may fail; the in-memory invalidation below still blocks
    // reuse of this credential until a new login replaces it or storage changes.
  }
  invalidatedToken = expiringToken || null;
  sessionMarkerToken = "";
  sessionMarkerValue = "";
}

export const clearToken = () => {
  invalidateStoredToken();
  loginAttemptSeq += 1;
};

/** Only a login attempt started after all earlier ones may commit its token. */
export function beginLoginAttempt(): number {
  loginAttemptSeq += 1;
  return loginAttemptSeq;
}

export function isLatestLoginAttempt(attempt: number): boolean {
  return attempt === loginAttemptSeq;
}

/** Opaque in-memory owner ID for cross-page handoffs; never expose the token. */
export function currentSessionMarker(): string {
  const value = token();
  if (!value) {
    sessionMarkerToken = "";
    sessionMarkerValue = "";
    return "";
  }
  if (sessionMarkerToken !== value) {
    sessionMarkerToken = value;
    sessionMarkerValue = `sm_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2)}${Math.random().toString(36).slice(2)}`;
  }
  return sessionMarkerValue;
}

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
  invalidateStoredToken();
  for (const listener of [...sessionExpiredListeners]) {
    try {
      listener();
    } catch {
      // One page's cleanup must not prevent other pages from clearing state.
    }
  }
}

const sessionStillCurrent = (sessionToken: string) =>
  !sessionToken || token() === sessionToken;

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
        try {
          if (result.statusCode === 401) {
            if (sessionToken && token() === sessionToken) expireSession();
            return reject(new Error("登录已过期，请重新登录"));
          }
          const body = parseResponseBody(result.data);
          const message =
            validMessage(body?.error) ??
            validMessage(body?.message) ??
            "头像上传失败，请重试";
          const url = body?.url;
          if (
            result.statusCode < 200 ||
            result.statusCode >= 300 ||
            typeof url !== "string" ||
            !url.trim()
          )
            return reject(new Error(message));
          if (!sessionStillCurrent(sessionToken))
            return reject(new Error("登录已过期，请重新登录"));
          resolve(mediaUrl(url));
        } catch {
          reject(new Error("头像上传失败，请重试"));
        }
      },
      fail: () => reject(new Error("网络连接失败，请重试")),
    }),
  );
}

function request<T>(path: string, data: object): Promise<T> {
  const sessionToken = token();
  const establishesSession =
    path === "/api/miniapp/login" || path === "/api/miniapp/verify";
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
        try {
          const status =
            typeof result.statusCode === "number" ? result.statusCode : 0;
          const body = parseResponseBody(result.data);
          if (status === 401) {
            if (!establishesSession && sessionToken && token() === sessionToken)
              expireSession();
            return reject(
              new Error(
                validMessage(body?.message) || "登录已过期，请重新登录",
              ),
            );
          }
          const rawErrors = Array.isArray(body?.errors) ? body.errors : [];
          const errorObjects = rawErrors.filter(isRecord);
          const unauthorized = errorObjects.some(
            (entry) =>
              isRecord(entry.extensions) &&
              entry.extensions.code === "UNAUTHORIZED",
          );
          if (unauthorized) {
            if (!establishesSession && sessionToken && token() === sessionToken)
              expireSession();
            return reject(new Error("登录已过期，请重新登录"));
          }
          if (status < 200 || status >= 300)
            return reject(
              new Error(validMessage(body?.message) || "请求失败，请稍后重试"),
            );
          // Logout intentionally returns 204 No Content.
          if (path === "/api/miniapp/logout" && status === 204) {
            if (!sessionStillCurrent(sessionToken))
              return reject(new Error("登录已过期，请重新登录"));
            return resolve({} as T);
          }
          if (
            !body ||
            (body.errors !== undefined && !Array.isArray(body.errors))
          )
            return reject(new Error("服务端返回异常，请稍后重试"));
          const messages = rawErrors
            .map((entry) =>
              typeof entry === "string"
                ? validMessage(entry)
                : isRecord(entry)
                  ? validMessage(entry.message)
                  : null,
            )
            .filter((message): message is string => Boolean(message));
          if (messages.length) return reject(new Error(messages.join("；")));
          if (rawErrors.length)
            return reject(new Error("服务端返回异常，请稍后重试"));
          if (path === "/graphql") {
            if (
              !("data" in body) ||
              !isRecord(body.data) ||
              Object.keys(body.data).length === 0
            )
              return reject(new Error("服务端返回异常，请稍后重试"));
          }
          if (!establishesSession && !sessionStillCurrent(sessionToken))
            return reject(new Error("登录已过期，请重新登录"));
          resolve(body as T);
        } catch {
          reject(new Error("服务端返回异常，请稍后重试"));
        }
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
  accessToken?: string | null;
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
