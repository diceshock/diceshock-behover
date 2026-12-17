import { parse } from "graphql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SSELink } from "@/client/graphql/client";

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, Array<() => void>>();
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  emit(name: string) {
    for (const listener of this.listeners.get(name) ?? []) listener();
  }
  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

function operation() {
  return {
    query: parse(
      'subscription { notificationReceived(userId: "p1") { id } }',
    ),
    variables: {},
    operationName: "notificationReceived",
  };
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SSELink reconnect", () => {
  it("wraps PubSub events under the field alias with resolver-shaped payload", () => {
    const link = new SSELink();
    const values: unknown[] = [];
    const subscription = link
      .request({
        query: parse(
          'subscription Status { liveOrder: orderStatusChanged(orderId: "o1") { currentStatus updatedAt } }',
        ),
        variables: {},
        operationName: "Status",
      } as never)
      ?.subscribe({ next: (value) => values.push(value) });
    const source = FakeEventSource.instances[0];
    source.onmessage?.({
      data: JSON.stringify({
        type: "order_status_changed",
        payload: { status: "active" },
        timestamp: Date.UTC(2026, 0, 1),
      }),
    } as MessageEvent);
    expect(values).toEqual([
      {
        data: {
          liveOrder: {
            status: "active",
            currentStatus: "active",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        },
      },
    ]);
    subscription?.unsubscribe();
  });

  it("reconnects after the server rotate event without ending the observable", () => {
    const link = new SSELink();
    const values: unknown[] = [];
    let error: unknown;
    const subscription = link
      // The link only reads query/variables/operationName.
      .request(operation() as never)
      ?.subscribe({
        next: (value) => values.push(value),
        error: (err) => {
          error = err;
        },
      });
    expect(FakeEventSource.instances).toHaveLength(1);
    const first = FakeEventSource.instances[0];
    first.onmessage?.({
      data: JSON.stringify({ id: "one" }),
    } as MessageEvent);
    first.emit("rotate");
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(error).toBeUndefined();
    FakeEventSource.instances[1].onmessage?.({
      data: JSON.stringify({ id: "two" }),
    } as MessageEvent);
    expect(values).toHaveLength(2);
    subscription?.unsubscribe();
    expect(FakeEventSource.instances[1].closed).toBe(true);
  });

  it("retries transient network failures and stops on permission rejection", () => {
    vi.useFakeTimers();
    const link = new SSELink();
    let error: unknown;
    const subscription = link
      .request(operation() as never)
      ?.subscribe({ error: (err) => (error = err) });
    const first = FakeEventSource.instances[0];
    first.readyState = FakeEventSource.CONNECTING;
    first.onerror?.();
    expect(error).toBeUndefined();
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);

    const second = FakeEventSource.instances[1];
    second.readyState = FakeEventSource.CLOSED;
    second.onerror?.();
    expect(error).toBeInstanceOf(Error);
    vi.advanceTimersByTime(30_000);
    expect(FakeEventSource.instances).toHaveLength(2);
    subscription?.unsubscribe();
  });
});
