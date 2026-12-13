import { demo } from "@/server";

// The web chat: the visitor's messages, reset and the "carrier down" switch, scoped to the visitor's cookie.
const handler = (req: Request) => demo.chat(req);

export { handler as GET, handler as POST };
