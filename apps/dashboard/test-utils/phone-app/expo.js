/**
 * The device services the phone app reads: its settings, secure storage and
 * route. The signed-in session and thread id come from the page address.
 */
const page = new URL(globalThis.location.href);
const stored = new Map([["clawql.mobile.session.v1", page.searchParams.get("session")]]);

export default {
  expoConfig: { extra: { clawqlApiBase: page.origin, fixtureMode: false } },
  getItem: async (key) => stored.get(key) ?? null,
  setItem: async (key, value) => void stored.set(key, value),
  removeItem: async (key) => void stored.delete(key),
};

export const getItemAsync = async (key) => stored.get(key) ?? null;
export const setItemAsync = async (key, value) => void stored.set(key, value);
export const deleteItemAsync = async (key) => void stored.delete(key);

export const useLocalSearchParams = () => ({ id: page.searchParams.get("thread") });
export const useRouter = () => ({ back: () => undefined });

export const setNotificationHandler = () => undefined;
export const getPermissionsAsync = async () => ({ status: "denied" });
export const requestPermissionsAsync = async () => ({ status: "denied" });
export const notificationAsync = async () => undefined;
export const NotificationFeedbackType = { Success: "success", Warning: "warning", Error: "error" };
export const AuthenticationType = { FINGERPRINT: 1, FACIAL_RECOGNITION: 2, IRIS: 3 };
export const maybeCompleteAuthSession = () => undefined;
export const makeRedirectUri = () => "clawql://auth/callback";
export const parse = () => ({ path: "", queryParams: {} });
