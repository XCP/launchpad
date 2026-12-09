import { J, router } from "#api/read/respond";

export const chatRoute = router();

/**
 * Edge-cached read-only preview of the latest chat messages and live reader
 * count for the default-collapsed homepage chat strip. Serves behind the colo
 * edge cache (15s) so passive homepage visitors and crawlers open 0 WebSockets.
 */
chatRoute.get("/v2/chat/preview", async (c) => {
  const id = c.env.CHAT_ROOM.idFromName("global");
  const stub = c.env.CHAT_ROOM.get(id);
  const result = await stub.preview(5);
  return J(c, { result }, 15);
});
