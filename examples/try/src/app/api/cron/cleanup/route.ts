import { demo } from "@/server";

// Vercel Cron calls it daily (vercel.json) with `Authorization: Bearer $CRON_SECRET`.
export const GET = (req: Request) => demo.cleanup(req);
