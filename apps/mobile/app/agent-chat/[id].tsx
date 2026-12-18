/**
 * Track E2 / E3 start — open a parked Agent Chat thread from a push deep link
 * and approve or reject without leaving the phone.
 */
import { Effect } from "effect";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";

import {
  decideAgentChatPermissionEffect,
  getAgentChatSessionEffect,
  type MobileAgentChatSession,
} from "@/src/services/api";
import { hapticErrorEffect, hapticSuccessEffect } from "@/src/services/device-ux";
import { useSession } from "@/src/state/SessionContext";
import { color, space } from "@/src/theme";
import {
  Body,
  Column,
  LoadingBlock,
  Meta,
  PrimaryButton,
  ScreenHost,
  ScreenScroll,
  SecondaryButton,
  SurfaceCard,
  Title,
} from "@/src/ui/primitives";

export default function AgentChatThreadScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { session } = useSession();
  const router = useRouter();
  const [thread, setThread] = useState<MobileAgentChatSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!session || !id) return;
    setLoading(true);
    setError(null);
    try {
      const found = await Effect.runPromise(getAgentChatSessionEffect(session, id));
      setThread(found);
      if (!found) setError("Thread not found.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Agent Chat.");
      setThread(null);
    } finally {
      setLoading(false);
    }
  }, [id, session]);

  useEffect(() => {
    void load();
  }, [load]);

  async function decide(decision: "allow-once" | "reject-once") {
    if (!session || !thread?.pendingPermission) return;
    setBusy(true);
    setError(null);
    try {
      const next = await Effect.runPromise(
        decideAgentChatPermissionEffect({
          session,
          permissionId: thread.pendingPermission.id,
          decision,
        })
      );
      setThread(next);
      setNote(decision === "allow-once" ? "Allowed once." : "Rejected.");
      await Effect.runPromise(
        decision === "allow-once" ? hapticSuccessEffect() : hapticErrorEffect()
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record the decision.");
      await Effect.runPromise(hapticErrorEffect());
    } finally {
      setBusy(false);
    }
  }

  const subtitle = [thread?.providerLabel ?? null, thread?.status ?? null]
    .filter(Boolean)
    .join(" · ");

  return (
    <ScreenHost testID="agent-chat-thread">
      <ScreenScroll>
        <Column spacing={space.md}>
          <View>
            <Title testID="agent-chat-thread-title">{thread?.title ?? "Agent Chat"}</Title>
            {subtitle ? <Meta>{subtitle}</Meta> : null}
          </View>

          {loading ? <LoadingBlock /> : null}
          {error ? (
            <Body testID="agent-chat-thread-error" color={color.error}>
              {error}
            </Body>
          ) : null}
          {note ? (
            <Body testID="agent-chat-thread-note" color={color.ok}>
              {note}
            </Body>
          ) : null}

          {thread?.pendingPermission ? (
            <SurfaceCard testID="agent-chat-pending">
              <Column spacing={space.sm}>
                <Meta>Waiting on you</Meta>
                <Body>{thread.pendingPermission.prompt}</Body>
                <PrimaryButton
                  testID="agent-chat-allow-once"
                  label={busy ? "Working…" : "Allow once"}
                  disabled={busy}
                  onPress={() => void decide("allow-once")}
                />
                <SecondaryButton
                  testID="agent-chat-reject-once"
                  label="Reject"
                  disabled={busy}
                  onPress={() => void decide("reject-once")}
                />
              </Column>
            </SurfaceCard>
          ) : thread && !loading ? (
            <SurfaceCard>
              <Column spacing={space.sm}>
                <Body>
                  {thread.reason ?? "Nothing is waiting on a person in this thread right now."}
                </Body>
                <SecondaryButton label="Back" onPress={() => router.back()} />
              </Column>
            </SurfaceCard>
          ) : null}
        </Column>
      </ScreenScroll>
    </ScreenHost>
  );
}
