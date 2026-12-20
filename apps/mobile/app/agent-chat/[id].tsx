/**
 * Track E3 — follow and reply on an Agent Chat thread on the phone:
 * work log, file diffs, composer send, approve / reject, and cancel.
 */
import { Effect } from "effect";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { TextInput, View } from "react-native";

import {
  decideAgentChatPermissionEffect,
  getAgentChatSessionEffect,
  sendAgentChatTurnEffect,
  stopAgentChatTurnEffect,
  type MobileAgentChatSession,
} from "@/src/services/api";
import { hapticErrorEffect, hapticSuccessEffect } from "@/src/services/device-ux";
import { useSession } from "@/src/state/SessionContext";
import { brand, color, space } from "@/src/theme";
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
  const [draft, setDraft] = useState("");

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

  async function cancelTurn() {
    if (!session || !thread) return;
    setBusy(true);
    setError(null);
    try {
      const next = await Effect.runPromise(
        stopAgentChatTurnEffect({ session, sessionId: thread.id })
      );
      setThread(next);
      setNote("Turn cancelled.");
      await Effect.runPromise(hapticSuccessEffect());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not cancel the turn.");
      await Effect.runPromise(hapticErrorEffect());
    } finally {
      setBusy(false);
    }
  }

  async function sendReply() {
    if (!session || !thread) return;
    const prompt = draft.trim();
    if (!prompt) return;
    setBusy(true);
    setError(null);
    try {
      const next = await Effect.runPromise(
        sendAgentChatTurnEffect({
          session,
          sessionId: thread.id,
          prompt,
          providerId: thread.providerId ?? "",
          modelId: thread.modelId ?? "",
        })
      );
      setThread(next);
      setDraft("");
      setNote("Sent.");
      await Effect.runPromise(hapticSuccessEffect());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send the reply.");
      await Effect.runPromise(hapticErrorEffect());
    } finally {
      setBusy(false);
    }
  }

  const subtitle = [thread?.providerLabel ?? null, thread?.status ?? null]
    .filter(Boolean)
    .join(" · ");
  const canCancel = thread?.status === "working" || thread?.status === "waiting_approval";
  const messages = thread?.messages ?? [];
  const activity = thread?.activity ?? [];
  const changes = thread?.changes ?? [];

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
          ) : null}

          {canCancel ? (
            <SecondaryButton
              testID="agent-chat-cancel"
              label={busy ? "Working…" : "Cancel turn"}
              disabled={busy}
              onPress={() => void cancelTurn()}
            />
          ) : null}

          {thread && !loading ? (
            <SurfaceCard testID="agent-chat-composer">
              <Column spacing={space.sm}>
                <Meta>Reply</Meta>
                <TextInput
                  testID="agent-chat-composer-input"
                  value={draft}
                  onChangeText={setDraft}
                  placeholder="Reply on this thread"
                  placeholderTextColor={brand.inkFaint}
                  accessibilityLabel="Agent Chat reply"
                  multiline
                  editable={!busy}
                  style={{
                    padding: space.md,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: brand.border,
                    color: brand.ink,
                    backgroundColor: brand.surface,
                    minHeight: 72,
                    textAlignVertical: "top",
                  }}
                />
                <PrimaryButton
                  testID="agent-chat-send"
                  label={busy ? "Working…" : "Send"}
                  disabled={busy || !draft.trim()}
                  onPress={() => void sendReply()}
                />
              </Column>
            </SurfaceCard>
          ) : null}

          {messages.length > 0 ? (
            <SurfaceCard testID="agent-chat-messages">
              <Column spacing={space.sm}>
                <Meta>Thread</Meta>
                {messages.map((message) => (
                  <View key={message.id}>
                    <Meta>
                      {message.role === "operator"
                        ? "You"
                        : message.role === "agent"
                          ? "Agent"
                          : "System"}
                    </Meta>
                    <Body>{message.text}</Body>
                  </View>
                ))}
              </Column>
            </SurfaceCard>
          ) : null}

          {activity.length > 0 ? (
            <SurfaceCard testID="agent-chat-work-log">
              <Column spacing={space.sm}>
                <Meta>Work log</Meta>
                {activity.map((row) => (
                  <View key={row.id}>
                    <Body>{row.detail ? `${row.title} · ${row.detail}` : row.title}</Body>
                  </View>
                ))}
              </Column>
            </SurfaceCard>
          ) : null}

          {changes.length > 0 ? (
            <SurfaceCard testID="agent-chat-changes">
              <Column spacing={space.sm}>
                <Meta>Changes</Meta>
                {changes.map((change) => (
                  <View key={`${change.path}:${change.status}`}>
                    <Body>{`${change.status} · ${change.path}`}</Body>
                    {change.diff ? (
                      <Meta testID={`agent-chat-change-diff-${change.path}`}>{change.diff}</Meta>
                    ) : null}
                  </View>
                ))}
              </Column>
            </SurfaceCard>
          ) : null}

          {thread && !loading && !thread.pendingPermission && messages.length === 0 ? (
            <SurfaceCard>
              <Column spacing={space.sm}>
                <Body>
                  {thread.reason ?? "Nothing is waiting on a person in this thread right now."}
                </Body>
              </Column>
            </SurfaceCard>
          ) : null}

          {thread && !loading ? (
            <SecondaryButton label="Back" onPress={() => router.back()} />
          ) : null}
        </Column>
      </ScreenScroll>
    </ScreenHost>
  );
}
