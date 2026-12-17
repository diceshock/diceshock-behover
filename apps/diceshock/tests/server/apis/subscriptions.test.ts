import { afterEach, expect, it, vi } from "vitest";
import { createPubSubIterator } from "@/server/graphql/resolvers/subscriptions";

afterEach(() => vi.useRealTimers());

function fakePubSub() {
  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"type":"order_status_changed","payload":{},"timestamp":1}\n\n',
        ),
      );
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    pubsub: {
      idFromName: () => "id",
      get: () => ({
        fetch: async () =>
          new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          }),
      }),
    } as never,
    isCancelled: () => cancelled,
  };
}

it("rotates the ordinary subscription iterator after five minutes", async () => {
  vi.useFakeTimers();
  const { pubsub, isCancelled } = fakePubSub();
  const iterator = createPubSubIterator(pubsub, "order:all");
  const first = await iterator.next();
  expect(first.done).toBe(false);
  expect(first.value).toMatchObject({ type: "order_status_changed" });

  await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
  const end = await iterator.next();
  expect(end.done).toBe(true);
  expect(isCancelled()).toBe(true);
});

it("cancels the upstream reader when the subscription is unsubscribed", async () => {
  const { pubsub, isCancelled } = fakePubSub();
  const iterator = createPubSubIterator(pubsub, "order:all");
  const first = await iterator.next();
  expect(first.done).toBe(false);
  await iterator.return(undefined);
  expect(isCancelled()).toBe(true);
});
