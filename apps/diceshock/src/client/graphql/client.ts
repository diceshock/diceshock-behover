import {
  ApolloClient,
  ApolloLink,
  type FetchResult,
  from,
  HttpLink,
  InMemoryCache,
  Observable,
  type Operation,
  split,
} from "@apollo/client";
import { getMainDefinition } from "@apollo/client/utilities";
import { print } from "graphql";

function subscriptionField(operation: Operation): {
  fieldName: string;
  responseKey: string;
} {
  const definition = getMainDefinition(operation.query);
  if (
    definition.kind === "OperationDefinition" &&
    definition.operation === "subscription"
  ) {
    const selection = definition.selectionSet.selections[0];
    if (selection && selection.kind === "Field") {
      return {
        fieldName: selection.name.value,
        responseKey:
          selection.alias?.value ??
          selection.name.value ??
          operation.operationName ??
          "subscription",
      };
    }
  }
  return {
    fieldName: operation.operationName || "subscription",
    responseKey: operation.operationName || "subscription",
  };
}

function subscriptionPayload(
  fieldName: string,
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  const isEnvelope =
    "payload" in parsed &&
    "timestamp" in parsed &&
    typeof parsed.timestamp === "number";
  if (!isEnvelope) return parsed;
  const payload = (parsed.payload ?? {}) as Record<string, unknown>;
  const updatedAt = new Date(parsed.timestamp as number).toISOString();
  switch (fieldName) {
    case "orderStatusChanged":
      return {
        ...payload,
        currentStatus: payload.currentStatus ?? payload.status,
        updatedAt,
      };
    case "notificationReceived":
      return { ...payload, createdAt: updatedAt };
    default:
      return { ...payload, updatedAt };
  }
}

class SSELink extends ApolloLink {
  request(operation: Operation): Observable<FetchResult> | null {
    return new Observable<FetchResult>((observer) => {
      const query = print(operation.query);
      const variables = JSON.stringify(operation.variables ?? {});
      const url = `/graphql/stream?query=${encodeURIComponent(query)}&variables=${encodeURIComponent(variables)}`;
      const { fieldName, responseKey } = subscriptionField(operation);

      let closed = false;
      let source: EventSource | null = null;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let attempt = 0;
      const clearRetry = () => {
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
      };
      const connect = () => {
        if (closed) return;
        const es = new EventSource(url);
        source = es;
        es.onopen = () => {
          attempt = 0;
        };
        es.onmessage = (event) => {
          if (es !== source) return;
          try {
            const parsed = JSON.parse(event.data) as Record<string, unknown>;
            observer.next({
              data: {
                [responseKey]: subscriptionPayload(fieldName, parsed),
              },
            });
          } catch {
            observer.error(new Error("SSE: failed to parse event data"));
          }
        };
        // The server sends this named event before its five-minute lifetime
        // close. Reconnect and re-authenticate without erroring the consumer.
        es.addEventListener("rotate", () => {
          if (es !== source) return;
          clearRetry();
          es.close();
          source = null;
          if (!closed) connect();
        });
        es.onerror = () => {
          if (es !== source || closed) return;
          const wasClosed = es.readyState === EventSource.CLOSED;
          es.close();
          source = null;
          if (wasClosed) {
            // Permission rejection (401/403) is terminal; do not loop.
            observer.error(new Error("SSE connection failed"));
            return;
          }
          // Transient network failure: retry with capped exponential backoff.
          const delay = Math.min(30_000, 1_000 * 2 ** attempt);
          attempt += 1;
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            connect();
          }, delay);
        };
      };
      connect();

      return () => {
        closed = true;
        clearRetry();
        source?.close();
        source = null;
      };
    });
  }
}

const errorLink = new ApolloLink((operation, forward) => {
  return forward(operation).map((response) => {
    if (response.errors) {
      for (const err of response.errors) {
        const networkErr = err.extensions?.code === "UNAUTHENTICATED";
        if (
          networkErr ||
          (err.extensions as Record<string, unknown> | undefined)
            ?.statusCode === 401
        ) {
          if (typeof window !== "undefined") {
            window.location.href = "/api/auth/signin";
          }
        }
      }
    }
    return response;
  });
});

const httpLink = new HttpLink({
  uri: "/graphql",
  credentials: "same-origin",
});

const splitLink = split(
  ({ query }) => {
    const definition = getMainDefinition(query);
    return (
      definition.kind === "OperationDefinition" &&
      definition.operation === "subscription"
    );
  },
  new SSELink(),
  httpLink,
);

const cache = new InMemoryCache({
  typePolicies: {
    boardGamesTable: { keyFields: ["id"] },
    activesTable: { keyFields: ["id"] },
    userInfoTable: { keyFields: ["id"] },
  },
});

export const apolloClient = new ApolloClient({
  link: from([errorLink, splitLink]),
  cache,
  defaultOptions: {
    watchQuery: { fetchPolicy: "cache-and-network" },
    query: { fetchPolicy: "cache-first" },
  },
});

export { SSELink };
