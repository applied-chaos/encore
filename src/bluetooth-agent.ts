import { randomUUID } from "node:crypto";
import { defineInterface, variantValue, type MessageBus } from "dbus-native";
import {
  BLUETOOTH_PROMPT_STREAM,
  type BluetoothAnswer,
  type BluetoothPrompt,
  type BluetoothPromptClosed,
  type BluetoothPromptKind,
} from "./wire-contract.js";

export const AGENT_PATH = "/org/encore/bluetooth/agent";

export const promptTiming = {
  timeoutMs: 30_000,
  setTimer: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as (fn: () => void, ms: number) => unknown,
  clearTimer: ((h: unknown) => clearTimeout(h as NodeJS.Timeout)) as (h: unknown) => void,
};

export interface PromptChannel {
  sendToSession(fingerprint: string, stream: typeof BLUETOOTH_PROMPT_STREAM, data: unknown): void;
  onBluetoothAnswer(cb: (fingerprint: string, answer: BluetoothAnswer) => void): void;
}

interface Pending {
  id: string;
  fingerprint: string;
  kind: BluetoothPromptKind;
  timer: unknown;
  settle(outcome: { value: string | number | boolean } | { error: BluezError }): void;
}

let channel: PromptChannel | null = null;
let pending: Pending | null = null;

export function attachPromptChannel(c: PromptChannel): void {
  channel = c;
  c.onBluetoothAnswer(answerPrompt);
}

// dbus-native replies to a failed method handler with the thrown error's `dbusName`.
type BluezError = Error & { dbusName: string };
const bluezError = (dbusName: string, message: string): BluezError => Object.assign(new Error(message), { dbusName });
const canceled = () => bluezError("org.bluez.Error.Canceled", "Canceled");
const rejected = () => bluezError("org.bluez.Error.Rejected", "Rejected");

function send(fingerprint: string, data: BluetoothPrompt | BluetoothPromptClosed): void {
  channel?.sendToSession(fingerprint, BLUETOOTH_PROMPT_STREAM, data);
}

function ask(
  fingerprint: string | null,
  kind: BluetoothPromptKind,
  name: string,
  passkey: string | undefined,
  onTimeout: () => void,
): Promise<string | number | boolean> {
  if (!fingerprint || !channel) return Promise.reject(canceled());
  const owner = fingerprint;
  pending?.settle({ error: canceled() });
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const finish = (outcome: Parameters<Pending["settle"]>[0]) => {
      if (pending?.id !== id) return;
      promptTiming.clearTimer(pending.timer);
      pending = null;
      send(owner, { id, closed: true });
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.value);
    };
    const timer = promptTiming.setTimer(() => {
      finish({ error: canceled() });
      onTimeout();
    }, promptTiming.timeoutMs);
    pending = { id, fingerprint: owner, kind, timer, settle: finish };
    send(owner, { id, kind, name, ...(passkey ? { passkey } : {}), deadline: Date.now() + promptTiming.timeoutMs });
  });
}

function answerPrompt(fingerprint: string, { id, value }: BluetoothAnswer): void {
  const p = pending;
  if (!p || p.id !== id || p.fingerprint !== fingerprint) return;
  if (value === null) return p.settle({ error: canceled() });
  if (p.kind === "confirm") {
    if (typeof value !== "boolean") return;
    return p.settle(value ? { value: true } : { error: rejected() });
  }
  if (typeof value !== "string") return;
  if (p.kind === "pin") {
    if (value.length === 0 || value.length > 16) return;
    return p.settle({ value });
  }
  if (!/^\d{1,6}$/.test(value)) return;
  p.settle({ value: Number(value) });
}

function closePending(): void {
  pending?.settle({ error: canceled() });
}

export interface AgentContext {
  fingerprint: string | null;
  cancelPairing(): void;
}

function agentInterface(bus: MessageBus, ctx: AgentContext) {
  const nameOf = async (path: string): Promise<string> => {
    try {
      const props = await bus.getInterface("org.bluez", path, "org.freedesktop.DBus.Properties");
      for (const prop of ["Alias", "Name"]) {
        const v = String(variantValue(await props.Get("org.bluez.Device1", prop)) ?? "");
        if (v) return v;
      }
    } catch {}
    return /dev_(.+)$/.exec(path)?.[1]?.replace(/_/g, ":") ?? "the speaker";
  };
  const prompt = async (kind: BluetoothPromptKind, path: string, passkey?: string) =>
    ask(ctx.fingerprint, kind, await nameOf(path), passkey, ctx.cancelPairing);
  const noReply = () => null;

  return defineInterface({
    name: "org.bluez.Agent1",
    methods: {
      Release: { handler: () => { closePending(); return null; } },
      Cancel: { handler: () => { closePending(); return null; } },
      RequestPinCode: { in: { device: "o" }, out: { pin: "s" }, handler: ({ device }) => prompt("pin", device) },
      RequestPasskey: { in: { device: "o" }, out: { passkey: "u" }, handler: ({ device }) => prompt("passkey", device) },
      RequestConfirmation: {
        in: { device: "o", passkey: "u" },
        handler: async ({ device, passkey }) => {
          await prompt("confirm", device, String(passkey).padStart(6, "0"));
          return null;
        },
      },
      DisplayPinCode: { in: { device: "o", pincode: "s" }, handler: noReply },
      DisplayPasskey: { in: { device: "o", passkey: "u", entered: "q" }, handler: noReply },
      RequestAuthorization: { in: { device: "o" }, handler: noReply },
      AuthorizeService: { in: { device: "o", uuid: "s" }, handler: noReply },
    },
  });
}

export async function tryRegisterAgent(bus: MessageBus, ctx: AgentContext): Promise<() => Promise<void>> {
  let exported: { remove(): Promise<void> } | undefined;
  let registered = false;
  try {
    exported = await bus.export(AGENT_PATH, agentInterface(bus, ctx));
    const mgr = await bus.getInterface("org.bluez", "/org/bluez", "org.bluez.AgentManager1");
    await mgr.RegisterAgent(AGENT_PATH, "KeyboardDisplay");
    registered = true;
    await mgr.RequestDefaultAgent(AGENT_PATH);
  } catch {}
  return async () => {
    closePending();
    if (registered) {
      try {
        const mgr = await bus.getInterface("org.bluez", "/org/bluez", "org.bluez.AgentManager1");
        await mgr.UnregisterAgent(AGENT_PATH);
      } catch {}
    }
    try { await exported?.remove(); } catch {}
  };
}
