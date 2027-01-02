import { createServiceClient } from "@/utils/supabase/server";

// The banner text from public.site_notice (edited in the Supabase table editor). Static and
// regenerated at most once a minute, so page views never query the database.
export const dynamic = "force-static";
export const revalidate = 60;

export async function GET() {
  let message: string | null = null;

  try {
    const supabase = await createServiceClient();
    const { data } = await supabase.from("site_notice").select("message").maybeSingle();
    if (typeof data?.message === "string" && data.message.trim().length > 0) {
      message = data.message.trim();
    }
  } catch {
    // No banner if Supabase is unreachable; the next regeneration tries again.
  }

  return Response.json(
    { message },
    {
      headers: {
        "Cache-Control": "public, max-age=300, s-maxage=60, stale-while-revalidate=600",
      },
    },
  );
}
