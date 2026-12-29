import { Effect } from "effect";

import { extractAccessToken } from "@/lib/api-auth";
import { verifyAccessTokenEffect } from "@/lib/managed/supabase-client";

/**
 * True when this browser is signed in and the new sign-in belongs to another person.
 *
 * A stranger can send a link that carries their own sign-in. Following it must not move
 * someone into the stranger's company, where their next upload would go.
 */
export const wouldReplaceAnotherPersonEffect = (
  req: Request,
  newUserId: string
): Effect.Effect<boolean> => {
  const accessToken = extractAccessToken(req);
  if (!accessToken) return Effect.succeed(false);
  return verifyAccessTokenEffect({ accessToken }).pipe(
    Effect.map((current) => current.userId !== newUserId),
    // An old or ended sign-in protects nothing.
    Effect.catch(() => Effect.succeed(false))
  );
};
