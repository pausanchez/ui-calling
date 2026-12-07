/**
 * What every Twilio product shares: credentials, REST errors, webhook signatures and the session subject.
 * Each product has its own entry: `@ui-calling/twilio/voice` (ConversationRelay) and `@ui-calling/twilio/sms`.
 * No SDK: the REST calls are a `fetch` each.
 */

/**
 * An API key (recommended: revocable, and can be restricted) or the account's Auth Token.
 * Webhook signatures are always made with the Auth Token, whichever you use here.
 */
export type TwilioCredentials =
  | { accountSid: string; apiKey: string; apiSecret: string }
  | { accountSid: string; authToken: string };

/** A Twilio REST call failed. `code` is Twilio's (e.g. 21408: SMS to that country isn't enabled), with its docs in `moreInfo`. */
export class TwilioError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly moreInfo?: string,
  ) {
    super(message);
    this.name = "TwilioError";
  }
}

export type FetchOption = { fetch?: typeof fetch };

/** POST a form to `/2010-04-01/Accounts/{sid}/{path}.json`. Empty values are left out. */
export async function twilioPost(
  credentials: TwilioCredentials,
  path: string,
  form: Record<string, string | undefined>,
  opts: FetchOption = {},
): Promise<Record<string, any>> {
  const [user, pass] = "apiKey" in credentials ? [credentials.apiKey, credentials.apiSecret] : [credentials.accountSid, credentials.authToken];
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) if (v) body.append(k, v);
  const res = await (opts.fetch ?? fetch)(`https://api.twilio.com/2010-04-01/Accounts/${credentials.accountSid}/${path}.json`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${user}:${pass}`)}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new TwilioError(json.message ?? `Twilio answered ${res.status}`, res.status, json.code, json.more_info);
  return json;
}

/**
 * The `subject` for ui-calling sessions of someone reached by phone, on a call or by SMS: the same person gets
 * the same subject on both. Use the E.164 number Twilio gives you (`From` on a call to you, `To` on one you place).
 */
export function phoneSubject(phone: string) {
  return `tel:${phone}`;
}

/**
 * Check `X-Twilio-Signature`: HMAC-SHA1, keyed with the Auth Token, of the full URL Twilio called followed by each
 * POST parameter's name and value, sorted by name. Only act on a webhook when this returns true.
 *
 * `url` is the public one Twilio called, query string included: behind a tunnel or proxy, not the one your server
 * sees. For the WebSocket ConversationRelay opens, pass its `wss://` URL and no params.
 */
export async function validateTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string> | URLSearchParams | undefined,
  signature: string | null | undefined,
) {
  if (!signature) return false;
  const pairs = params instanceof URLSearchParams ? [...params] : Object.entries(params ?? {});
  pairs.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const data = url + pairs.map(([k, v]) => k + v).join("");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(authToken), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  const expected = btoa(String.fromCharCode(...mac));
  if (signature.length !== expected.length) return false;
  // Constant-time comparison.
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}
