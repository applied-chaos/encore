import { randomUUID } from "node:crypto";
import dbus from "dbus-next";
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
  settle(outcome: { value: string | number | boolean } | { error: dbus.DBusError }): void;
}

let channel: PromptChannel | null = null;
let pending: Pending | null = null;

export function attachPromptChannel(c: PromptChannel): void {
  channel = c;
  c.onBluetoothAnswer(answerPrompt);
}

const canceled = () => new dbus.DBusError("org.bluez.Error.Canceled", "Canceled");
const rejected = () => new dbus.DBusError("org.bluez.Error.Rejected", "Rejected");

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

class Agent1 extends dbus.interface.Interface {
  constructor(private bus: dbus.MessageBus, private ctx: AgentContext) {
    super("org.bluez.Agent1");
  }

  private async nameOf(path: string): Promise<string> {
    try {
      const obj = await this.bus.getProxyObject("org.bluez", path);
      const props = obj.getInterface("org.freedesktop.DBus.Properties");
      for (const prop of ["Alias", "Name"]) {
        const v = String((await props.Get("org.bluez.Device1", prop)).value ?? "");
        if (v) return v;
      }
    } catch {}
    return /dev_(.+)$/.exec(path)?.[1]?.replace(/_/g, ":") ?? "the speaker";
  }

  private async prompt(kind: BluetoothPromptKind, path: string, passkey?: string) {
    return ask(this.ctx.fingerprint, kind, await this.nameOf(path), passkey, this.ctx.cancelPairing);
  }

  Release() { closePending(); }
  Cancel() { closePending(); }
  RequestPinCode(device: string) { return this.prompt("pin", device) as Promise<string>; }
  RequestPasskey(device: string) { return this.prompt("passkey", device) as Promise<number>; }
  async RequestConfirmation(device: string, passkey: number) {
    await this.prompt("confirm", device, String(passkey).padStart(6, "0"));
  }
  DisplayPinCode() {}
  DisplayPasskey() {}
  RequestAuthorization() {}
  AuthorizeService() {}
}
Agent1.configureMembers({
  methods: {
    Release: { inSignature: "", outSignature: "" },
    Cancel: { inSignature: "", outSignature: "" },
    RequestPinCode: { inSignature: "o", outSignature: "s" },
    RequestPasskey: { inSignature: "o", outSignature: "u" },
    RequestConfirmation: { inSignature: "ou", outSignature: "" },
    DisplayPinCode: { inSignature: "os", outSignature: "" },
    DisplayPasskey: { inSignature: "ouq", outSignature: "" },
    RequestAuthorization: { inSignature: "o", outSignature: "" },
    AuthorizeService: { inSignature: "os", outSignature: "" },
  },
});

export async function tryRegisterAgent(bus: dbus.MessageBus, ctx: AgentContext): Promise<() => Promise<void>> {
  const agent = new Agent1(bus, ctx);
  let registered = false;
  try {
    bus.export(AGENT_PATH, agent);
    const obj = await bus.getProxyObject("org.bluez", "/org/bluez");
    const mgr = obj.getInterface("org.bluez.AgentManager1");
    await mgr.RegisterAgent(AGENT_PATH, "KeyboardDisplay");
    registered = true;
    await mgr.RequestDefaultAgent(AGENT_PATH);
  } catch {}
  return async () => {
    closePending();
    if (registered) {
      try {
        const obj = await bus.getProxyObject("org.bluez", "/org/bluez");
        await obj.getInterface("org.bluez.AgentManager1").UnregisterAgent(AGENT_PATH);
      } catch {}
    }
    try { bus.unexport(AGENT_PATH, agent); } catch {}
  };
}
