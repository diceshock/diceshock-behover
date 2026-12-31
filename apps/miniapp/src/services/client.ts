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
let invalidatedWhileUnreadable = false;
let loginAttemptSeq = 0;
let sessionVersion = 0;
let sessionMarkerToken = "";
let sessionMarkerValue = "";

export const SESSION_UNAVAILABLE_MESSAGE = "登录状态暂时无法读取，请稍后重试";

export type SessionRead = {
  status: "authenticated" | "anonymous" | "unavailable";
  token: string;
};

export type SessionBoundState = "current" | "unavailable" | "changed";

type SessionProof = {
  token: string;
  version: number;
  status: "current" | "unavailable";
};

type RequestOutcome<T> = {
  body: T;
  session: SessionProof | null;
};

function readStoredToken():
  | { readable: true; value: string }
  | { readable: false } {
  try {
    return { readable: true, value: wx.getStorageSync<string>(tokenKey) ?? "" };
  } catch {
    return { readable: false };
  }
}

export function readSession(): SessionRead {
  const stored = readStoredToken();
  if (!stored.readable) return { status: "unavailable", token: "" };
  const value = stored.value;
  if (!value) invalidatedWhileUnreadable = false;
  if (invalidatedWhileUnreadable) return { status: "anonymous", token: "" };
  if (invalidatedToken !== null && value !== invalidatedToken)
    invalidatedToken = null;
  if (value && value === invalidatedToken)
    return { status: "anonymous", token: "" };
  return value
    ? { status: "authenticated", token: value }
    : { status: "anonymous", token: "" };
}

export const token = (): string => {
  const session = readSession();
  return session.status === "authenticated" ? session.token : "";
};

export type SessionSnapshot = {
  status: SessionRead["status"];
  token: string;
  version: number;
};

export function snapshotSession(): SessionSnapshot {
  const session = readSession();
  return {
    status: session.status,
    token: session.status === "authenticated" ? session.token : "",
    version: sessionVersion,
  };
}

export const saveToken = (value: string) => {
  wx.setStorageSync(tokenKey, value);
  invalidatedToken = null;
  invalidatedWhileUnreadable = false;
  sessionMarkerToken = "";
  sessionMarkerValue = "";
  sessionVersion += 1;
  loginAttemptSeq += 1;
  notifySessionChanged();
};

function invalidateStoredToken() {
  let expiringToken: string | null = null;
  let readFailed = false;
  try {
    expiringToken = wx.getStorageSync<string>(tokenKey) ?? "";
  } catch {
    readFailed = true;
  }
  try {
    wx.removeStorageSync(tokenKey);
  } catch {
    // Storage deletion may fail; the in-memory invalidation below still blocks
    // reuse of this credential until a new login replaces it or storage changes.
  }
  if (readFailed) {
    invalidatedToken = null;
    invalidatedWhileUnreadable = true;
  } else {
    invalidatedToken = expiringToken || null;
    invalidatedWhileUnreadable = false;
  }
  sessionMarkerToken = "";
  sessionMarkerValue = "";
  sessionVersion += 1;
  notifySessionChanged();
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
  const session = readSession();
  const value = session.status === "authenticated" ? session.token : "";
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
type SessionChangedListener = () => void;
const sessionChangedListeners = new Set<SessionChangedListener>();

/**
 * Subscribe to any session identity change: explicit logout (clearToken),
 * login/account switch (saveToken) and expiry. Pages that keep personal data
 * in memory use this to drop it immediately, while the authoritative
 * onSessionExpired listeners keep their "please sign in again" messaging.
 */
export function onSessionChanged(listener: SessionChangedListener) {
  sessionChangedListeners.add(listener);
  return () => {
    sessionChangedListeners.delete(listener);
  };
}

function notifySessionChanged() {
  for (const listener of [...sessionChangedListeners]) {
    try {
      listener();
    } catch {
      // One page's cleanup must not prevent other pages from clearing state.
    }
  }
}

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

function sessionRejection(sessionToken: string): string | null {
  if (!sessionToken) return null;
  const session = readSession();
  if (session.status === "unavailable") return SESSION_UNAVAILABLE_MESSAGE;
  if (session.status !== "authenticated" || session.token !== sessionToken)
    return "登录已过期，请重新登录";
  return null;
}

function sessionRequestStillCurrent(
  sessionToken: string,
  requestSessionVersion: number,
): boolean {
  return sessionBoundState(sessionToken, requestSessionVersion) !== "changed";
}

export function sessionBoundState(
  sessionToken: string,
  requestSessionVersion: number,
): SessionBoundState {
  if (!sessionToken || requestSessionVersion !== sessionVersion)
    return "changed";
  const session = readSession();
  if (session.status === "unavailable") return "unavailable";
  return session.status === "authenticated" && session.token === sessionToken
    ? "current"
    : "changed";
}

export function sessionSnapshotState(
  snapshot: SessionSnapshot,
): SessionBoundState {
  if (snapshot.version !== sessionVersion) return "changed";
  if (!snapshot.token) return "current";
  return sessionBoundState(snapshot.token, snapshot.version);
}

/** Absolute media URL for avatars and other /cdn assets served by the Worker. */
export const mediaUrl = (url: string | null | undefined): string =>
  url?.startsWith("/") ? apiOrigin + url : (url ?? "");

export function uploadAvatar(filePath: string): Promise<string> {
  const session = readSession();
  if (session.status === "unavailable")
    return Promise.reject(new Error(SESSION_UNAVAILABLE_MESSAGE));
  const sessionToken = session.status === "authenticated" ? session.token : "";
  const requestSessionVersion = sessionVersion;
  return new Promise((resolve, reject) =>
    wx.uploadFile({
      url: `${apiOrigin}/api/miniapp/avatar`,
      filePath,
      name: "file",
      header: { Authorization: `Bearer ${sessionToken}` },
      success(result) {
        try {
          if (result.statusCode === 401) {
            if (
              sessionToken &&
              sessionRequestStillCurrent(sessionToken, requestSessionVersion)
            )
              expireSession();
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
          const rejection = sessionRejection(sessionToken);
          if (rejection) return reject(new Error(rejection));
          resolve(mediaUrl(url));
        } catch {
          reject(new Error("头像上传失败，请重试"));
        }
      },
      fail: () => reject(new Error("网络连接失败，请重试")),
    }),
  );
}

function requestOutcome<T>(
  path: string,
  data: object,
  allowUnavailableSession = false,
): Promise<RequestOutcome<T>> {
  const establishesSession =
    path === "/api/miniapp/login" || path === "/api/miniapp/verify";
  const session = readSession();
  if (session.status === "unavailable" && !establishesSession)
    return Promise.reject(new Error(SESSION_UNAVAILABLE_MESSAGE));
  const sessionToken = session.status === "authenticated" ? session.token : "";
  const requestSessionVersion = sessionVersion;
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
            if (
              !establishesSession &&
              sessionToken &&
              sessionRequestStillCurrent(sessionToken, requestSessionVersion)
            )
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
            if (
              !establishesSession &&
              sessionToken &&
              sessionRequestStillCurrent(sessionToken, requestSessionVersion)
            )
              expireSession();
            return reject(new Error("登录已过期，请重新登录"));
          }
          if (status < 200 || status >= 300)
            return reject(
              new Error(validMessage(body?.message) || "请求失败，请稍后重试"),
            );
          // Logout intentionally returns 204 No Content.
          if (path === "/api/miniapp/logout" && status === 204) {
            if (
              sessionToken &&
              sessionBoundState(sessionToken, requestSessionVersion) ===
                "changed"
            )
              return reject(new Error("登录已过期，请重新登录"));
            return resolve({ body: {} as T, session: null });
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
          if (!establishesSession) {
            if (allowUnavailableSession && sessionToken) {
              const state = sessionBoundState(
                sessionToken,
                requestSessionVersion,
              );
              if (state === "changed")
                return reject(new Error("登录已过期，请重新登录"));
              return resolve({
                body: body as T,
                session: {
                  token: sessionToken,
                  version: requestSessionVersion,
                  status: state,
                },
              });
            }
            const rejection = sessionRejection(sessionToken);
            if (rejection) return reject(new Error(rejection));
          }
          resolve({ body: body as T, session: null });
        } catch {
          reject(new Error("服务端返回异常，请稍后重试"));
        }
      },
      fail: () => reject(new Error("网络连接失败，请重试")),
    }),
  );
}

function request<T>(path: string, data: object): Promise<T> {
  return requestOutcome<T>(path, data).then((result) => result.body);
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

export type SessionBoundGraphqlResult<TResult> = {
  data: TResult;
  session: SessionProof;
};

export async function graphqlWithSession<TResult, TVariables>(
  document: TypedDocumentString<TResult, TVariables>,
  ...[variables]: TVariables extends Record<string, never>
    ? []
    : [variables: TVariables]
): Promise<SessionBoundGraphqlResult<TResult>> {
  const result = await requestOutcome<{ data: TResult }>(
    "/graphql",
    {
      query: document.toString(),
      variables: variables ?? {},
    },
    true,
  );
  if (!result.session) throw new Error("登录已过期，请重新登录");
  return { data: result.body.data, session: result.session };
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
