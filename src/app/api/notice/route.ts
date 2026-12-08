import { get } from "@vercel/edge-config";
import { createServiceClient } from "@/utils/supabase/server";

// The banner text. Static and regenerated at most once a minute, so page views never query a
// backend. Source: public.site_notice (edited in the Supabase table editor), which works on any
// host. While the site still runs on Vercel, an empty row falls back to the Edge Config key it used
// before, so the current notice keeps showing until it's moved; remove the fallback with the
// Vercel deployment.
export const dynamic = "force-static";
export const revalidate = 60;

const EDGE_CONFIG_KEY = process.env.NEXT_PUBLIC_NOTICE_KEY ?? "global_notice_message";

const nonEmpty = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

async function fromSupabase() {
  try {
    const supabase = await createServiceClient();
    const { data } = await supabase.from("site_notice").select("message").maybeSingle();
    return nonEmpty(data?.message);
  } catch {
    return null;
  }
}

async function fromEdgeConfig() {
  if (!process.env.EDGE_CONFIG) return null; // only set on Vercel
  try {
    return nonEmpty(await get<string | null>(EDGE_CONFIG_KEY));
  } catch {
    return null;
  }
}

export async function GET() {
  const message = (await fromSupabase()) ?? (await fromEdgeConfig());

  return Response.json(
    { message },
    {
      headers: {
        "Cache-Control": "public, max-age=300, s-maxage=60, stale-while-revalidate=600",
      },
    },
  );
}
