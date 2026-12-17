# @ui-calling/sqlite

Sessions, events and uploaded files in a SQLite file, on Node's built-in `node:sqlite` (Node 22.13+): nothing to install or run. Links and the agent's context survive restarts.

```ts
import { sqliteStore, sqliteIdentity } from "@ui-calling/sqlite";

export const store = sqliteStore(); // .ui-calling/ui-calling.db in production
createUiCalling({ store, ... });
store.db; // the DatabaseSync: keep your own tables next to ui-calling's
```

On Node 22, 23, 24 before 24.15 and 25 before 25.7, your server prints `ExperimentalWarning: SQLite is an experimental feature and might change at any time` the first time it loads the store (on a Vite app, again each time the API restarts; also in `next build`). It's Node's notice about its own module, not an error from ui-calling, and the store works the same: ignore it, or run Node 24.15+, 25.7+ or 26 or later, where it's gone. ui-calling doesn't silence it: the warning has no code of its own, so the narrowest flag is `NODE_OPTIONS=--disable-warning=ExperimentalWarning`, which hides Node's other experimental warnings too (`--no-warnings` hides every warning).

`UI_CALLING_DB` overrides the default path (a test's own file, or `:memory:`). `sqliteIdentity(store)` links a chat user to your customer or employee record with one-time codes (used by the `link-account` block). On hosts without a lasting disk, implement `UiStore` for your database.
