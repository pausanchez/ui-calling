import { demo } from "@/server";

// The routes the screens talk to: the session, its events, and uploaded files. No dev routes: the app is public.
const handler = (req: Request) => demo.screens(req);

export { handler as GET, handler as POST, handler as DELETE };
