# Roadmap

No dates: this is what we're working toward, in rough order. Things move as people use ui-calling and tell us what gets in their way ([Discussions](https://github.com/pausanchez/ui-calling/discussions), [issues](https://github.com/pausanchez/ui-calling/issues)).

## Now: easy to find and to try

- A demo you can open from a URL, without cloning or installing.
- A five-minute path from nothing to one screen and one agent.
- Recipes for what people ask next: making the person trust the link the agent sends, and defining a screen's evals, fallbacks and guardrails.
- Telling the agent about events from any web page, without React.
- Deciding which packages are core and which are experimental.

## Next: dependable in production

- Abandoned screens always reach the agent, also on serverless and when the store has a hiccup.
- Schema migrations for the SQLite and Postgres stores, and a load test with several instances.
- Adapters that treat filters, errors and user turns the same way.
- A send helper for the WhatsApp Cloud API, and live, model-backed tests for the adapters.
- Automated accessibility checks on the screens and blocks.
- More blocks (payslip viewer, document signing, availability calendar) and more languages in them (English and Spanish today).

## Toward 0.1.0 (stable)

The preview label comes off when:

- the event pilot has run, and what it found is fixed or listed under known limits;
- a coding agent can build a surface from the packages on npm alone (done twice, repeated per release);
- at least one product we don't own runs it with real users.

Details in [RELEASE.md](RELEASE.md#0-the-gates). The contract is [frozen](README.md#whats-stable) for the `0.1` previews, so these changes are additive.
