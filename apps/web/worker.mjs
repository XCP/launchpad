// OpenNext generates this module before Wrangler bundles the custom entry point.
// eslint-disable-next-line no-restricted-imports -- generated Worker is outside src's @/ alias
import handler, { DOQueueHandler as OpenNextQueue, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";
// eslint-disable-next-line no-restricted-imports -- worker entry runs outside src's @/ alias
import { wrapWorkerHandler } from "./worker-edge-guard.mjs";

export default wrapWorkerHandler(handler);
export { DOShardedTagCache, BucketCachePurge };

/** Keep completed retries completed across Durable Object restarts.
 * OpenNext 1.20.6 removed terminal jobs from memory while leaving failed_state
 * in SQLite; 1.20.20 fixed this upstream, and this subclass remains as a
 * regression guard while delegating everything else to the pinned adapter.
 */
export class DOQueueHandler extends OpenNextQueue {
  async executeRevalidation(message) {
    const wasRetrying = this.routeInFailedState.has(message.MessageDeduplicationId);
    await super.executeRevalidation(message);
    if (wasRetrying && !this.disableSQLite && !this.routeInFailedState.has(message.MessageDeduplicationId)) {
      this.sql.exec("DELETE FROM failed_state WHERE id = ?", message.MessageDeduplicationId);
    }
  }
}
