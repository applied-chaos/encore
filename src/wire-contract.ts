export type SoloistState =
  | "waiting"
  | "acquiring"
  | "starting"
  | "running"
  | "backoff"
  | "expired-reacquiring"
  | "stopped";

export type ClientAuth = "auth-token" | "readonly-token" | "session-cookie";

export interface RelayStatus {
  enabled: boolean;
  connected: boolean;
  lastConnectAt: number | null;
  lastError: string | null;
}

export interface ExternalSnapcastStatus {
  mode: "off" | "push" | "pull";
  capturing: boolean;   // the pw-record feeder is running
  connected: boolean;   // push: our connection to the external snapserver is up
  clients: number;      // pull: external snapservers currently reading from us
  lastError: string | null;
}

// Compact status snapshot (buildProxyStatus): the webhook field is a summary only —
// full delivery detail rides the separate `webhooks` stream.
export interface ProxyStatus {
  soloist: { state: SoloistState | null; upstream: boolean; loggedIn: boolean | null };
  clients: number;
  relay: RelayStatus;
  webhook: { at: number; type: string; status: number | null; ok: boolean } | null;
}

export interface ClientMeta {
  id: string;
  remoteAddr: string;
  tier: "control" | "readonly";
  auth: ClientAuth;
  connectedAt: number;
  userAgent: string;
}

export interface WebhookDelivery {
  at: number; // start of the delivery attempt, not when it was recorded
  type: string;
  url: string;
  status: number | null; // null on network/timeout error (no response)
  durationMs: number;
  reqHeaders: Record<string, string>; // authorization redacted to "Bearer ***"
  respHeaders: Record<string, string>; // allowlisted only, lowercase keys
  respBody: string; // capped to WEBHOOK_RESP_BODY_CAP bytes, "…[truncated]" if it overflowed
  error: string | null;
}

// proxy_status is subscribed implicitly; the rest are opt-in.
export const DEBUG_STREAMS = ["frame", "clients", "webhooks", "proxy_status"] as const;
export type DebugStream = (typeof DEBUG_STREAMS)[number];

export type BluetoothPromptKind = "pin" | "passkey" | "confirm";

// Pushed on the "bluetooth_prompt" stream, only to the browser session that started the Bluetooth Pairing.
export interface BluetoothPrompt {
  id: string;
  kind: BluetoothPromptKind;
  name: string;
  passkey?: string; // confirm only: the 6-digit code to compare with the speaker
  deadline: number; // epoch ms after which the pairing cancels itself
}

// Pushed on "bluetooth_prompt" when a prompt is answered, cancelled or timed out.
export interface BluetoothPromptClosed {
  id: string;
  closed: true;
}

// Browser -> Proxy over the App-Control WebSocket. value: PIN/passkey text, true/false for confirm, null to cancel.
export interface BluetoothAnswer {
  type: "bluetooth_answer";
  id: string;
  value: string | boolean | null;
}
