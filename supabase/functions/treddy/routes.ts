// Every route of the treddy function, apart from Deno.serve (index.ts) so the
// tests can call them.

import { router } from "../_shared/router.ts";
import { handleMCP } from "./mcp.ts";
import { handleAuthorizeStart, handleRegister, handleToken } from "./mcp-oauth.ts";
import { handleRefreshTokens } from "./refresh-tokens.ts";
import { handleCollectStats } from "./stats-sync.ts";
import { handleConnectStart, handleThreadsCallback, handleThreadsRedirect } from "./threads-login.ts";

export const handler = router("treddy", {
  "mcp": { POST: handleMCP },
  "oauth/register": { POST: handleRegister },
  "oauth/authorize-start": { POST: handleAuthorizeStart },
  "oauth/threads-callback": { POST: handleThreadsCallback },
  "oauth/token": { POST: handleToken },
  "threads-oauth": { GET: handleThreadsRedirect },
  "connect/start": { POST: handleConnectStart },
  "refresh-tokens": { POST: handleRefreshTokens },
  "collect-stats": { POST: handleCollectStats },
});
