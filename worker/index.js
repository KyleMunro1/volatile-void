/* Volatile Void on Cloudflare Workers.
 *
 * Everything in public/ (the game) is served straight from Cloudflare's asset
 * store without this code running at all. Only a request that matches no file
 * - the leaderboard at /api/scores - reaches here, so there is one copy of the
 * board's rules, in functions/api/scores.js. */
import { onRequest } from "../functions/api/scores.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/scores") return onRequest({ request, env, ctx });
    return env.ASSETS.fetch(request);
  },
};
