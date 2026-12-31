import { getCloudflareContext } from "@opennextjs/cloudflare";
import { holdsChatMinimum } from "@/lib/chat-eligibility";
import { handleRemoteChat, type RemoteChatEnv } from "@/lib/chat-remote";

/** Chat from our other sites. See lib/chat-remote. */
export async function POST(request: Request) {
  const { env } = await getCloudflareContext({ async: true });
  return handleRemoteChat(request, env as unknown as RemoteChatEnv, holdsChatMinimum);
}

export const OPTIONS = POST;
