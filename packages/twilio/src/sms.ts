/**
 * SMS through Twilio's Messages API: how a screen's link reaches someone on a call, who has no chat to tap it in.
 */
import { twilioPost, type FetchOption, type TwilioCredentials } from "./index.js";

export type SmsOptions = {
  /** E.164, e.g. "+34600000000". */
  to: string;
  /** Your Twilio number, or leave it out and pass `messagingServiceSid`. */
  from?: string;
  messagingServiceSid?: string;
  body: string;
  /** Twilio POSTs each delivery status here: an SMS can still fail after this call succeeds. */
  statusCallback?: string;
};

/**
 * Send one SMS. Resolves once Twilio accepts it (`status` is usually "queued"); throws a `TwilioError` it refuses,
 * e.g. 21408 when the country isn't enabled under Messaging Geographic Permissions.
 *
 * ```ts
 * const run = await ui.runTool(name, input, who);
 * // The label is the link's text in the caller's language ("Elegir hora"); `run.summary` is English, for the agent.
 * if (run.ok && !run.silent) await sendSms(credentials, { to: caller, from: number, body: `${run.link.label}: ${run.link.url}` });
 * ```
 *
 * To try it without an account, pass `{ fetch }`: `fakeTwilioApi()` from `@ui-calling/twilio/testing` keeps the texts.
 */
export async function sendSms(credentials: TwilioCredentials, sms: SmsOptions, opts?: FetchOption): Promise<{ sid: string; status: string }> {
  if (!sms.from && !sms.messagingServiceSid) throw new Error("Pass `from` (your Twilio number) or `messagingServiceSid`");
  const res = await twilioPost(
    credentials,
    "Messages",
    { To: sms.to, From: sms.from, MessagingServiceSid: sms.messagingServiceSid, Body: sms.body, StatusCallback: sms.statusCallback },
    opts,
  );
  return { sid: res.sid, status: res.status };
}
