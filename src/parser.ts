/**
 * AMI wire format helpers.
 *
 * Part of asterisk-ami-node by Tahir Almas, ICT Innovations (https://ictinnovations.com).
 */

/** One AMI message. Repeated keys are folded into a single newline-joined value. */
export type AmiMessage = Record<string, string>;

/** One AMI action to send. An array value means "repeat this header once per
 *  element" (e.g. several `Variable:` lines on one Originate). */
export type AmiAction = Record<string, string | string[]>;

/** AMI terminates every message with a blank line. */
export const MSG_END = "\r\n\r\n";

export class AmiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmiError";
  }
}

/** Parse one AMI message body. Repeated keys (notably Output) are joined with newlines. */
export function parseMessage(raw: string): AmiMessage {
  const msg: AmiMessage = {};
  for (const line of raw.split("\r\n")) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    msg[key] = msg[key] === undefined ? value : `${msg[key]}\n${value}`;
  }
  return msg;
}

/**
 * Turn a set of fields into an AMI action frame.
 *
 * AMI is newline delimited with no escaping, so a value carrying CR or LF would
 * end the current action early and let the rest be read as a second action. Any
 * field built from untrusted input is therefore rejected rather than sanitised.
 *
 * An array value emits one header line per element: AMI's repeated-key form,
 * e.g. several `Variable:` headers on one Originate, which Asterisk treats as
 * repeated keys. Each element gets the same CR/LF guard as a scalar value, so
 * the injection protection is unchanged.
 */
export function serializeAction(fields: AmiAction): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      const str = String(item);
      if (/[\r\n]/.test(str) || /[\r\n:]/.test(key)) {
        throw new AmiError(
          `Refusing to send AMI field "${key}": line breaks in a value can inject a second action`,
        );
      }
      lines.push(`${key}: ${str}`);
    }
  }
  return lines.join("\r\n") + MSG_END;
}

/** Keep only the event rows of a list action, dropping the Response and Complete wrappers. */
export function listRows(msgs: AmiMessage[], eventName: string): AmiMessage[] {
  const wanted = eventName.toLowerCase();
  return msgs.filter((m) => (m.Event ?? "").toLowerCase() === wanted);
}
