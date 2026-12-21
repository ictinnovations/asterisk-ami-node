/**
 * Asterisk Manager Interface (AMI) client.
 *
 * Part of asterisk-ami-node by Tahir Almas, ICT Innovations (https://ictinnovations.com).
 * No third-party dependencies: AMI is a line protocol over plain TCP.
 */

import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import { AmiError, MSG_END, parseMessage, serializeAction, type AmiAction, type AmiMessage } from "./parser.js";

export interface AmiReconnectOptions {
  /** Give up after this many consecutive failures. Infinity keeps trying. */
  retries?: number;
  /** Delay before the first retry. Doubles each attempt up to maxDelayMs. */
  delayMs?: number;
  maxDelayMs?: number;
}

export interface AmiOptions {
  host: string;
  port?: number;
  username: string;
  password: string;
  /** Wrap the connection in TLS. Asterisk needs tlsenable=yes in manager.conf. */
  tls?: boolean;
  /** Reject self-signed certificates. Defaults to false, matching common lab setups. */
  rejectUnauthorized?: boolean;
  /** Applies to connecting and to waiting for an action reply. */
  timeoutMs?: number;
  /**
   * Value for the Events field at login. "on" streams the event firehose,
   * "off" suppresses it, or name specific classes such as "call,agent".
   */
  events?: string;
  /** Send a Ping action on an idle connection, which also detects a dead socket. */
  keepAliveMs?: number;
  /** Reconnect and re-login after an unexpected disconnect. */
  reconnect?: boolean | AmiReconnectOptions;
}

/** Events emitted by AmiClient. */
export interface AmiClientEvents {
  /** Every AMI event not claimed by a pending action. */
  event: [AmiMessage];
  /** Any parsed message, actions replies included. Useful for logging. */
  message: [AmiMessage];
  connect: [];
  close: [];
  reconnecting: [attempt: number, delayMs: number];
  reconnected: [];
  error: [Error];
  /** Named per AMI event, for example client.on("Hangup", ...). */
  [key: string]: unknown[];
}

const DEFAULT_PORT = 5038;
const DEFAULT_TIMEOUT = 10_000;

/**
 * What a pending action made of an incoming message.
 *
 * "claimed" matters: a list action owns its rows long before the Complete event
 * arrives, and those rows must not also reach the event stream.
 */
type WaiterResult = "ignored" | "claimed" | "done";
interface Waiter {
  handle: (msg: AmiMessage) => WaiterResult;
  /** Called when the connection goes away before the reply arrives. */
  fail: (err: Error) => void;
}

export class AmiClient extends EventEmitter<AmiClientEvents> {
  private socket?: net.Socket;
  private buffer = "";
  private actionSeq = 0;
  private connected = false;
  private greeting = "";
  private closing = false;
  private keepAliveTimer?: NodeJS.Timeout;
  private reconnectAttempt = 0;

  /** Resolvers waiting on a message, checked in order against each parsed message. */
  private waiters: Waiter[] = [];

  private readonly opts: Required<
    Pick<AmiOptions, "host" | "port" | "username" | "password" | "timeoutMs" | "events">
  > &
    AmiOptions;

  constructor(options: AmiOptions) {
    super();
    this.opts = {
      port: DEFAULT_PORT,
      timeoutMs: DEFAULT_TIMEOUT,
      events: "on",
      ...options,
    };
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** The "Asterisk Call Manager/x.y.z" line the server sends before login. */
  get serverGreeting(): string {
    return this.greeting.trim();
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.closing = false;
    await this.openSocket();
    await this.login();
    this.reconnectAttempt = 0;
    this.startKeepAlive();
    this.emit("connect");
  }

  /** Close the connection and stop reconnecting. */
  close(): void {
    this.closing = true;
    this.teardown();
  }

  /**
   * Send an action and collect its reply.
   *
   * List-style actions (CoreShowChannels, PJSIPShowEndpoints and friends) answer
   * with a Response message, then one event per row, then a "...Complete" event.
   * Everything with a matching ActionID is returned, Complete event included.
   */
  async action(fields: AmiAction, timeoutMs?: number): Promise<AmiMessage[]> {
    if (!this.socket || !this.connected) throw new AmiError("AMI not connected");
    return this.sendAction(fields, timeoutMs);
  }

  /**
   * Run an Asterisk CLI command and return its raw text output.
   *
   * The caller decides whether the command is allowed. Anything reaching here is
   * run with full manager privileges, so never pass unreviewed user input.
   */
  async command(cli: string, timeoutMs?: number): Promise<string> {
    const msgs = await this.action({ Action: "Command", Command: cli }, timeoutMs);
    const first = msgs[0] ?? {};
    if ((first.Response ?? "").toLowerCase() === "error") {
      throw new AmiError(first.Message ?? `Asterisk rejected: ${cli}`);
    }
    // Asterisk 14+ returns the text in an "Output" key that repeats per line;
    // parseMessage folds repeats into one newline-joined value.
    return first.Output ?? "";
  }

  /** Send an action without waiting for the reply. */
  send(fields: AmiAction): void {
    if (!this.socket || !this.connected) throw new AmiError("AMI not connected");
    this.socket.write(serializeAction(fields));
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeout = this.opts.timeoutMs;
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err instanceof AmiError ? err : new AmiError(`AMI connect failed: ${err.message}`));
      };

      const onReady = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      const socket = this.opts.tls
        ? tls.connect(
            {
              host: this.opts.host,
              port: this.opts.port,
              rejectUnauthorized: this.opts.rejectUnauthorized ?? false,
            },
            onReady,
          )
        : net.connect({ host: this.opts.host, port: this.opts.port }, onReady);

      socket.setTimeout(timeout, () => fail(new AmiError(`AMI connect timed out after ${timeout}ms`)));
      socket.once("error", fail);
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => this.onData(chunk));
      this.socket = socket;
    }).then(() => {
      const socket = this.socket!;
      socket.setTimeout(0);
      socket.removeAllListeners("error");
      socket.on("error", (err) => this.emitError(err));
      socket.on("close", () => this.onSocketClose());
      this.connected = true;
    });
  }

  private async login(): Promise<void> {
    const reply = await this.sendAction({
      Action: "Login",
      Username: this.opts.username,
      Secret: this.opts.password,
      Events: this.opts.events,
    });

    if ((reply[0]?.Response ?? "").toLowerCase() !== "success") {
      const reason = reply[0]?.Message ?? "unknown reason";
      this.closing = true;
      this.teardown();
      throw new AmiError(`AMI login rejected: ${reason}`);
    }
  }

  private sendAction(fields: AmiAction, timeoutMs?: number): Promise<AmiMessage[]> {
    const actionId = `ami-${++this.actionSeq}-${Date.now()}`;
    const timeout = timeoutMs ?? this.opts.timeoutMs;
    const collected: AmiMessage[] = [];

    // Serialize before registering the waiter so a rejected field throws cleanly.
    const payload = serializeAction({ ...fields, ActionID: actionId });

    const result = new Promise<AmiMessage[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.dropWaiter(waiter);
        // A timeout after some rows arrived is usually a missing Complete event,
        // so hand back what we have rather than losing it.
        if (collected.length) resolve(collected);
        else reject(new AmiError(`AMI action ${fields.Action} timed out after ${timeout}ms`));
      }, timeout);

      const waiter: Waiter = {
        handle: (msg) => {
          if (msg.ActionID !== actionId) return "ignored";
          collected.push(msg);

          const isError = (msg.Response ?? "").toLowerCase() === "error";
          const isFinalEvent = /complete$/i.test(msg.Event ?? "");
          // A Response with no EventList header is a single-shot reply.
          const isLoneResponse =
            msg.Response !== undefined && (msg.EventList ?? "").toLowerCase() !== "start";

          if (isError || isFinalEvent || isLoneResponse) {
            clearTimeout(timer);
            resolve(collected);
            return "done";
          }
          return "claimed";
        },
        fail: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };

      this.waiters.push(waiter);
    });

    this.socket!.write(payload);
    return result;
  }

  /**
   * Emit an error only when someone is listening.
   *
   * A peer that resets the socket is routine, not fatal, and an unhandled
   * "error" event would take the whole process down. The failure still reaches
   * the caller through the rejected pending actions and the "close" event.
   */
  private emitError(err: Error): void {
    if (this.listenerCount("error") > 0) this.emit("error", err);
  }

  private dropWaiter(waiter: Waiter): void {
    const idx = this.waiters.indexOf(waiter);
    if (idx !== -1) this.waiters.splice(idx, 1);
  }

  private onData(chunk: string): void {
    // The greeting arrives without a trailing blank line, so strip it once.
    if (!this.greeting && chunk.startsWith("Asterisk Call Manager")) {
      const nl = chunk.indexOf("\r\n");
      if (nl === -1) return; // greeting split across segments, wait for the rest
      this.greeting = chunk.slice(0, nl);
      chunk = chunk.slice(nl + 2);
    }

    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf(MSG_END)) !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + MSG_END.length);
      if (raw.trim()) this.dispatch(parseMessage(raw));
    }
  }

  private dispatch(msg: AmiMessage): void {
    this.emit("message", msg);

    for (let i = 0; i < this.waiters.length; i++) {
      const result = this.waiters[i]!.handle(msg);
      if (result === "done") {
        this.waiters.splice(i, 1);
        return;
      }
      if (result === "claimed") return;
    }

    // Nothing claimed it, so it belongs to the event stream.
    if (msg.Event) {
      this.emit("event", msg);
      this.emit(msg.Event, msg);
    }
  }

  private startKeepAlive(): void {
    const interval = this.opts.keepAliveMs;
    if (!interval) return;
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      this.action({ Action: "Ping" }).catch(() => this.socket?.destroy());
    }, interval);
    this.keepAliveTimer.unref?.();
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = undefined;
  }

  /** Fail everything still waiting, so no caller is left hanging until its timeout. */
  private rejectPending(err: Error): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.fail(err);
    this.buffer = "";
    this.greeting = "";
  }

  private teardown(): void {
    this.connected = false;
    this.stopKeepAlive();
    const socket = this.socket;
    this.socket = undefined;
    this.rejectPending(new AmiError("AMI connection closed"));
    socket?.removeAllListeners("close");
    socket?.destroy();
  }

  private onSocketClose(): void {
    if (!this.connected) return;
    this.connected = false;
    this.stopKeepAlive();
    this.rejectPending(new AmiError("AMI connection closed"));
    this.emit("close");
    if (!this.closing) void this.scheduleReconnect();
  }

  private async scheduleReconnect(): Promise<void> {
    const cfg = this.opts.reconnect;
    if (!cfg) return;
    const { retries = Infinity, delayMs = 1000, maxDelayMs = 30_000 } =
      typeof cfg === "object" ? cfg : {};

    if (this.reconnectAttempt >= retries) {
      this.emitError(new AmiError(`AMI reconnect gave up after ${retries} attempts`));
      return;
    }

    this.reconnectAttempt++;
    const wait = Math.min(delayMs * 2 ** (this.reconnectAttempt - 1), maxDelayMs);
    this.emit("reconnecting", this.reconnectAttempt, wait);

    await new Promise((r) => setTimeout(r, wait));
    if (this.closing) return;

    try {
      await this.openSocket();
      await this.login();
      this.reconnectAttempt = 0;
      this.startKeepAlive();
      this.emit("reconnected");
    } catch (err) {
      this.emitError(err as Error);
      this.teardown();
      if (!this.closing) void this.scheduleReconnect();
    }
  }
}
