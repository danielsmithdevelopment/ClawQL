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
  MobileApiError,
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

const REFRESH_MS = 3_000;

/** `MobileApiError` carries its text in `reason`; its `message` is empty. */
function agentChatErrorText(err: unknown, fallback: string): string {
  const reason = err instanceof MobileApiError ? err.reason.trim() : "";
  return reason && !/^(http_\d+|missing_session)$/.test(reason) ? reason : fallback;
}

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
  const [answeredId, setAnsweredId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!session || !id) return;
    setLoading(true);
    setError(null);
    try {
      const found = await Effect.runPromise(getAgentChatSessionEffect(session, id));
      setThread(found);
      if (!found) setError("Thread not found.");
    } catch (err) {
      setError(agentChatErrorText(err, "Could not load Agent Chat."));
      setThread(null);
    } finally {
      setLoading(false);
    }
  }, [id, session]);

  useEffect(() => {
    void load();
  }, [load]);

  // The answer, or the next request, arrives while this screen is open.
  const running = thread?.status === "working" || thread?.status === "waiting_approval";
  useEffect(() => {
    if (!session || !id || !running || busy) return;
    let current = true;
    const timer = setInterval(() => {
      void Effect.runPromise(getAgentChatSessionEffect(session, id)).then(
        (found) => {
          if (current && found) setThread(found);
        },
        // A missed refresh is retried by the next one.
        () => undefined
      );
    }, REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [busy, id, running, session]);

  // A paired computer clears the request only once it has the answer.
  const pending =
    thread?.pendingPermission && thread.pendingPermission.id !== answeredId
      ? thread.pendingPermission
      : null;

  async function decide(decision: "allow-once" | "reject-once") {
    if (!session || !pending) return;
    setBusy(true);
    setError(null);
    try {
      const next = await Effect.runPromise(
        decideAgentChatPermissionEffect({
          session,
          permissionId: pending.id,
          decision,
        })
      );
      setThread(next);
      setAnsweredId(pending.id);
      setNote(decision === "allow-once" ? "Allowed once." : "Rejected.");
      await Effect.runPromise(
        decision === "allow-once" ? hapticSuccessEffect() : hapticErrorEffect()
      );
    } catch (err) {
      setError(agentChatErrorText(err, "Could not record the decision."));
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
      setAnsweredId(pending?.id ?? null);
      setNote("Turn cancelled.");
      await Effect.runPromise(hapticSuccessEffect());
    } catch (err) {
      setError(agentChatErrorText(err, "Could not cancel the turn."));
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
      if (next.status === "blocked") {
        setNote(null);
        setError(next.reason ?? "The agent could not start.");
        await Effect.runPromise(hapticErrorEffect());
        return;
      }
      setNote("Sent.");
      await Effect.runPromise(hapticSuccessEffect());
    } catch (err) {
      setError(agentChatErrorText(err, "Could not send the reply."));
      await Effect.runPromise(hapticErrorEffect());
    } finally {
      setBusy(false);
    }
  }

  const subtitle = [thread?.providerLabel ?? null, thread?.status ?? null]
    .filter(Boolean)
    .join(" · ");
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

          {pending ? (
            <SurfaceCard testID="agent-chat-pending">
              <Column spacing={space.sm}>
                <Meta>Waiting on you</Meta>
                <Body>{pending.prompt}</Body>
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

          {running ? (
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

          {thread && !loading && !pending && messages.length === 0 ? (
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
