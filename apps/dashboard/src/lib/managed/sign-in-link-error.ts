export const ALREADY_SIGNED_IN_AS_SOMEONE_ELSE =
  "You are already signed in as another person. Sign out first, then ask for a new link.";

/**
 * What the sign-in page says when it was opened with `?error=`.
 *
 * Anyone can write that address, so its words are never shown. Otherwise a link to our own
 * sign-in page could carry a stranger's message, such as a phone number to call.
 */
export function signInLinkErrorMessage(raw: string | null): string | null {
  const text = raw?.trim().toLowerCase();
  if (!text) return null;
  if (/\b(invalid|expired)\b/.test(text)) return "Email link is invalid or has expired";
  if (text === ALREADY_SIGNED_IN_AS_SOMEONE_ELSE.toLowerCase()) {
    return ALREADY_SIGNED_IN_AS_SOMEONE_ELSE;
  }
  if (/cancell?ed/.test(text)) return "Sign-in was cancelled. Start again from this page.";
  if (/pkce|no session/.test(text)) return "Sign-in was interrupted. Start again from this page.";
  if (/access_denied|denied/.test(text)) return "Your sign-in provider did not allow this sign-in.";
  return "Could not sign in. Try again from this page, or ask your admin.";
}
