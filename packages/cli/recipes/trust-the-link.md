# Make the person trust the link

Use it when everything depends on someone tapping a link the agent sent by WhatsApp or SMS. People have learned that links in messages are how scams start. They tap when the link looks like you, the message says what it's for, the preview shows your brand, and the page shows what they asked about before it asks for anything.

Full example: the demo's order status. The agent's message names the order (`SCRIPT.status` in `server/agent.ts`), and `index.html` has the preview tags.

## Your own domain

Set `baseUrl` to a domain the person already knows from you: your site's, or a subdomain of it.

```ts
export const ui = createUiCalling({
  baseUrl: "https://screens.acme-store.com",   // links are https://screens.acme-store.com/s/<token>
  // ...
});
```

- **Not a shortener, a tunnel or your host's default domain** (`*.vercel.app`, `*.ngrok.app`). Spam filters flag shorteners, people can't tell where a short link goes, and a host's domain could be anyone's.
- **https, always.** `bindToDevice` and `verify` cookies are `Secure` when `baseUrl` is https (GUIDE.md, "Security model").
- **On WhatsApp the person sees your business name and a button, not the URL**: `whatsappCtaMessage` sends the link as a button with the surface's `cta` label. Keep the label a verb with an object ("Track order", "Pick a shift"), not "Open" or "Click here". The domain still shows when they hold the button or the page opens.
- **On SMS the URL is the message.** Send from a sender your carrier registration covers, so the message isn't filtered, and keep the domain short and recognisable.

## The link preview

Where a chat shows the URL (SMS, a WhatsApp text message with a URL, Telegram, iMessage), it fetches the page and shows a card from its Open Graph tags. Put your brand and what the page is in it, the same for every link:

```html
<!-- on the page that serves /s/<token>: index.html on Vite -->
<meta property="og:site_name" content="Acme Store" />
<meta property="og:title" content="Acme Store" />
<meta property="og:description" content="Your orders, returns and shifts, on Acme's secure page." />
<meta property="og:image" content="https://screens.acme-store.com/preview.png" />  <!-- absolute: crawlers don't resolve relative URLs -->
<meta property="og:type" content="website" />
<meta name="robots" content="noindex, nofollow" />  <!-- a link is private: never in search -->
```

With `init` on Next.js or React Router, the page it writes (`app/s/[token]/page.tsx`, `app/routes/s.$token.tsx`) already sets `noindex`, and `og:title` and `og:site_name` from `UI_CALLING_PAGE_TITLE` (your shop's name): set it and the preview has your name. Add the image and description to the page's metadata yourself. On Vite the screen shares your app's `index.html`, which `init` doesn't touch: add the tags above to it.

**No personal data in the preview, ever: no name, no order number, no amount.** The preview is seen by whoever sees the chat: a lock-screen notification, a forwarded message, a shared phone. And it's fetched by servers that aren't yours. Keep the tags static: don't build them from the token, and don't load the session on the server to render the page (a loader that calls `ui.open`). The pages `init` writes load the data in the browser.

### A preview doesn't open the screen

| What fetches the link | What it gets | Counts as opened? |
|---|---|---|
| A fetcher that reads only the HTML (WhatsApp's, Telegram's, Slack's unfurler) | The page's HTML and its tags. It never runs the screen, so it never calls the session routes | No |
| A previewer that renders the page and runs its JavaScript (iMessage's, search renderers) | The page, but the session routes answer `403 link_preview` before they read the session: no `resolve`, no data, no device claimed on a `bindToDevice` link, no event | No |
| The person's browser, in-app browsers included | The screen | Yes: the first load records `opened` |

`@ui-calling/server` tells previewers apart by user agent (`LINK_PREVIEW` in its routes): iMessage's preview sends one ending in `facebookexternalhit/1.1 Facebot Twitterbot/1.0`. So the agent never hears "they opened it" from a preview, `wakeOnOpen` doesn't wake it, and a link bound to one device stays free for the person. A previewer that sends an ordinary browser's user agent can't be told apart: it would open the screen like a person.

## Say what it's for, in the message

The link should be the answer to what the person just asked, and the message should say so with the thing it's about:

> Here's the live status of your order A-1042. You can also change the delivery from there 👇  `[Track order]`

- **Name the order, the shift or the reason.** "Your order A-1042", "the shift on Friday", "to book the pickup". A message with only "tap here" looks like every scam. The order number is fine in the message: it's your chat with them, unlike the preview.
- **One sentence before the button.** The agent's system prompt in the demo says: "When you open one, its link is attached to your message as a button automatically. Never paste URLs; say in one sentence what they'll find there." The tool result tells the model the button's label, so it can say "tap Track order".
- **A link they didn't ask for says why it's coming**: a follow-up ("Did you manage to check your order?") or a template outside WhatsApp's 24-hour window. Fill the template's body with the order number (`whatsappTemplateMessage`'s `body`), so it reads like the conversation it continues.
- **On SMS, a sentence, then the URL**, not the URL alone: `Your order A-1042 is on its way. Track it here: https://screens.acme-store.com/s/…`.

## Show first, ask later

The first thing the screen shows is what they came for: their order, with the number the message named. Recognising it is what tells them the page is really you. Then:

- **Never ask for a password, a card number, bank details, a full ID number, or a code from another service** (a login or bank code). That's exactly what phishing asks for, and once one of your screens does, people can't tell yours from a fake. Payments go through your payment provider's own page.
- **If you must know who they are first, ask for what they already have with you, and say why**: a PIN, or a code you just sent to the contact you have (`verify: true`, recipe [`verify-before-showing`](verify-before-showing.md)). The step explains why it's asking before the field ("This shows your payslip, so we check it's you").
- **Ask for what the task needs, when it needs it**, and fill in what they already said in the chat (recipe [`prefill`](prefill.md)). A form that opens asking for an address, a phone and a date of birth before showing anything gets closed.

## Check it

Open a link for a test user and fetch it as WhatsApp's crawler does, then as iMessage's previewer:

```bash
npx ui-calling link order-status order_id=A-1042   # prints the link: https://<your app>/s/<token>
curl -s -A "WhatsApp/2.24.25.81 A" https://<your app>/s/<token> | grep -E 'og:|robots'
curl -s -o /dev/null -w '%{http_code}\n' -A "facebookexternalhit/1.1 Facebot Twitterbot/1.0" https://<your app>/api/ui/sessions/<token>   # 403
npx ui-calling events                              # no opened yet
```

The tags come back with nothing about the user, and `events` shows no `opened` until you open the link in a browser. Then look at the message as a stranger would: does it say who it's from and what it's for, without the link?

## Watch out

- **Analytics on the screen's page count previews.** A previewer that runs JavaScript runs your analytics script too. Count opens from `opened`, not page views.
- **A per-link `og:image`** (a map of their delivery, their order's photo) is personal data in the preview: keep the image your logo.
- **Previews are cached** by the chat app and its servers for a while: change a tag and the old card may show for a day.

## In the ui-calling repo

Not in the package: these are files in the ui-calling repo, for reading. The links work on GitHub, and `npx ui-calling guide <recipe>` prints them as GitHub URLs.

- The preview tags: [`index.html`](../../../apps/demo/index.html)
- The message that names the order: `SCRIPT.status` and `SYSTEM_PROMPT` in [`agent.ts`](../../../apps/demo/server/agent.ts)
- Previewers refused before the session is read: `LINK_PREVIEW` in [`index.ts`](../../server/src/index.ts)
- The pages `init` writes: [`next-page.tsx`](../templates/init/next-page.tsx), [`rr-surface-page.tsx`](../templates/init/rr-surface-page.tsx)
- Proof: [`link-preview.spec.ts`](../../../e2e/link-preview.spec.ts) (WhatsApp's fetcher gets the tags and nothing personal, iMessage's previewer gets `link_preview`, neither records `opened`, the person's tap does); "link previews: …" in [`test-runtime.ts`](../../../scripts/test-runtime.ts) (no `resolve`, no device claim, no event, in-app browsers still open it); the generated pages' tags in [`test-cli.mjs`](../../../scripts/test-cli.mjs)
