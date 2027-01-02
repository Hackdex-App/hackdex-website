"use server";

import { createClient, createServiceClient } from "@/utils/supabase/server";
import type { TablesInsert, TablesUpdate, Database } from "@/types/db";
import { presignedPutObject, removeObject, PATCHES_BUCKET, COVERS_BUCKET } from "@/utils/storage/server";
import { revalidatePath, revalidateTag } from "next/cache";
import { redirect } from "next/navigation";
import { APIEmbed } from "discord-api-types/v10";
import { sendDiscordMessageEmbed } from "@/utils/discord";
import { checkEditPermission, checkPatchEditPermission } from "@/utils/hack";
import { getCachedTagsWithUsage, resolveTagIdsInOrder } from "@/data/tags";
import { sendTransactionalEmail } from "@/utils/email";
import { renderEmail } from "@/emails/render";
import { approveDiscordReviewThread } from "@/utils/discord-rest";
import {
  ensureHackReviewThread,
  getHackReviewThread,
  postHackReviewMessage,
} from "@/utils/hack-review";
import { revalidateDiscoverCatalog } from "@/app/discover/revalidate";
import { aiColumns, parseAiLevels, type AiLevels } from "@/utils/aiDisclosure";
import { isCoverKeyFor, newPatchKey } from "@/utils/storageKeys";
import { MAX_COVERS, SUMMARY_MAX, TITLE_MAX } from "@/data/hackLimits";
import { baseRoms } from "@/data/baseRoms";
import type { PatchFormat } from "@/utils/patching";
import { parseHackRedirect } from "@/utils/hackRedirect";
import { getHackBaseRomIds, replaceHackBaseRoms, validateKnownBaseRomIds } from "@/utils/hacks/save-base-roms";
import { uniqueBaseRomIds } from "@/utils/hacks/base-roms";
import { MAX_MULTI_BASE_ROMS } from "@/utils/hacks/multi-entry";

export async function updateHack(args: {
  slug: string;
  title?: string;
  summary?: string;
  description?: string;
  base_rom?: string;
  /** Every base ROM, in order, for hacks with more than one. The first becomes base_rom. */
  base_roms?: string[];
  language?: string;
  completion_status?: Database["public"]["Enums"]["Completion Status"] | null;
  version?: string;
  box_art?: string | null;
  social_links?: {
    discord?: string;
    twitter?: string;
    pokecommunity?: string;
    github?: string;
  } | null;
  tags?: string[];
  /** Only for hacks uploaded on someone else's behalf; neither may be cleared. */
  original_author?: string;
  permission_from?: string;
  verification_contact_info?: string | null;
  show_emulators?: boolean;
  /** Replaces the whole AI disclosure and marks it confirmed now. */
  ai?: { levels: AiLevels; note: string | null };
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, permission_from, is_archive, approved, base_rom")
    .eq("slug", args.slug)
    .maybeSingle();
  if (hErr) return { ok: false, error: hErr.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;

  const permission = await checkEditPermission(hack, user.id, supabase);
  if (!permission.canEdit) {
    return { ok: false, error: "Forbidden" } as const;
  }

  const updatePayload: TablesUpdate<"hacks"> = {};
  let baseRomsChanged = false;
  if (args.title !== undefined) {
    if (!args.title.trim() || args.title.length > TITLE_MAX) return { ok: false, error: `Keep the title between 1 and ${TITLE_MAX} characters` } as const;
    updatePayload.title = args.title;
  }
  if (args.summary !== undefined) {
    if (args.summary.length > SUMMARY_MAX) return { ok: false, error: `Keep the summary to ${SUMMARY_MAX} characters` } as const;
    updatePayload.summary = args.summary;
  }
  if (args.description !== undefined) updatePayload.description = args.description;
  // A single base_rom is a one-item list, so hack_base_roms always mirrors base_rom.
  const nextBaseRoms = args.base_roms !== undefined
    ? uniqueBaseRomIds(args.base_roms)
    : args.base_rom !== undefined ? [args.base_rom] : null;
  if (nextBaseRoms) {
    if (nextBaseRoms.length === 0 || !nextBaseRoms.every((id) => baseRoms.some((r) => r.id === id))) return { ok: false, error: "Choose a base ROM from the list" } as const;
    if (nextBaseRoms.length > MAX_MULTI_BASE_ROMS) return { ok: false, error: `Choose up to ${MAX_MULTI_BASE_ROMS} base ROMs` } as const;
    const invalid = validateKnownBaseRomIds(nextBaseRoms);
    if (invalid) return { ok: false, error: invalid } as const;
    // Patches are built against these ROMs; switching after an upload would make players patch the wrong game.
    const currentBaseRoms = await getHackBaseRomIds(supabase, args.slug, hack.base_rom);
    if (nextBaseRoms.join() !== currentBaseRoms.join()) {
      const { count } = await supabase.from("patches").select("id", { count: "exact", head: true }).eq("parent_hack", args.slug);
      if (count) return { ok: false, error: "The base ROM is locked once a patch is uploaded" } as const;
      baseRomsChanged = true;
    }
    updatePayload.base_rom = nextBaseRoms[0];
  }
  if (args.language !== undefined) updatePayload.language = args.language;
  if (args.completion_status !== undefined) {
    if (args.completion_status === null) {
      return { ok: false, error: "Completion status is required" } as const;
    }
    updatePayload.completion_status = args.completion_status;
  }
  if (args.version !== undefined) updatePayload.version = args.version;
  if (args.box_art !== undefined) updatePayload.box_art = args.box_art;
  if (args.social_links !== undefined) updatePayload.social_links = args.social_links;
  if (args.show_emulators !== undefined) updatePayload.show_emulators = args.show_emulators;
  if (args.original_author !== undefined || args.permission_from !== undefined) {
    // A custom display name alone (original_author without permission_from) isn't an upload on someone's behalf.
    if (!hack.permission_from) {
      return { ok: false, error: "This hack was not uploaded on someone else's behalf" } as const;
    }
    if (args.original_author?.trim() === "" || args.permission_from?.trim() === "") {
      return { ok: false, error: "Name the creator and where they gave permission" } as const;
    }
    if (args.original_author !== undefined) updatePayload.original_author = args.original_author.trim();
    if (args.permission_from !== undefined) updatePayload.permission_from = args.permission_from.trim();
  }
  if (args.verification_contact_info !== undefined) {
    updatePayload.verification_contact_info = args.verification_contact_info?.trim() || null;
  }
  if (args.ai !== undefined) {
    const levels = parseAiLevels(args.ai.levels);
    if (!levels) return { ok: false, error: "Pick a level for every area of the AI label" } as const;
    if ((args.ai.note?.length ?? 0) > 1000) return { ok: false, error: "Keep the AI explanation under 1,000 characters" } as const;
    Object.assign(updatePayload, aiColumns(levels, args.ai.note));
  }

  if (Object.keys(updatePayload).length > 0) {
    // The service role: credits and the AI label are server-only in the database, and the checks above already ran.
    const service = await createServiceClient();
    const { error: uErr } = await service
      .from("hacks")
      .update(updatePayload)
      .eq("slug", args.slug);
    if (uErr) return { ok: false, error: uErr.message } as const;
    if (baseRomsChanged && nextBaseRoms) {
      const saved = await replaceHackBaseRoms(service, args.slug, nextBaseRoms);
      if (!saved.ok) return saved;
    }
  }

  if (args.tags) {
    const catalog = await getCachedTagsWithUsage();
    const resolved = resolveTagIdsInOrder(args.tags, catalog);
    const desiredIds = resolved.map((t) => t.id);

    const { data: currentLinks, error: curErr } = await supabase
      .from("hack_tags")
      .select("tag_id")
      .eq("hack_slug", args.slug);
    if (curErr) return { ok: false, error: curErr.message } as const;

    const currentIds = new Set((currentLinks || []).map((r) => r.tag_id));
    const desiredSet = new Set(desiredIds);

    // Remove links for tags that are no longer present
    const toRemove = Array.from(currentIds).filter((id) => !desiredSet.has(id));
    if (toRemove.length > 0) {
      const { error: delErr } = await supabase
        .from("hack_tags")
        .delete()
        .eq("hack_slug", args.slug)
        .in("tag_id", toRemove);
      if (delErr) return { ok: false, error: delErr.message } as const;
    }

    // Upsert links for all desired tags with the correct order
    if (desiredIds.length > 0) {
      const rows: TablesInsert<"hack_tags">[] = desiredIds.map((id, index) => ({
        hack_slug: args.slug,
        tag_id: id,
        order: index + 1,
      }));

      const { error: upErr } = await supabase
        .from("hack_tags")
        .upsert(rows, { onConflict: "hack_slug,tag_id" });
      if (upErr) return { ok: false, error: upErr.message } as const;
    }

    // Update tags_updated_at if anything was added or removed (but not reordered)
    const tagsUpdated = toRemove.length > 0 || desiredIds.some((id) => !currentIds.has(id));
    if (tagsUpdated) {
      const { error: upErr } = await supabase
        .from("hacks")
        .update({ tags_updated_at: new Date().toISOString() })
        .eq("slug", args.slug);
      if (upErr) return { ok: false, error: upErr.message } as const;
    }
  }

  revalidateTag(`hack:${args.slug}:metadata`, { expire: 0 });
  revalidatePath(`/hack/${args.slug}`);
  // Only listed hacks are in the catalog; drafts autosave constantly and would rebuild it each time.
  if (hack.approved) revalidateDiscoverCatalog();
  // The upload step confirms against this stamp.
  return { ok: true, aiDisclosedAt: updatePayload.ai_disclosed_at ?? null } as const;
}

export async function saveHackCovers(args: { slug: string; coverUrls: string[] }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, permission_from, is_archive, approved")
    .eq("slug", args.slug)
    .maybeSingle();
  if (hErr) return { ok: false, error: hErr.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;

  const permission = await checkEditPermission(hack, user.id, supabase);
  if (!permission.canEdit) {
    return { ok: false, error: "Forbidden" } as const;
  }

  // Fetch current covers to compute removals and preserve alt text
  const { data: currentRows, error: cErr } = await supabase
    .from("hack_covers")
    .select("id, url, alt")
    .eq("hack_slug", args.slug)
    .order("position", { ascending: true });
  if (cErr) return { ok: false, error: cErr.message } as const;

  const existingAltMap = new Map((currentRows || []).map((r) => [r.url, r.alt || null]));
  const existingIdMap = new Map((currentRows || []).map((r) => [r.url, r.id]));
  const currentUrls = new Set((currentRows || []).map((r) => r.url));
  const desiredSet = new Set(args.coverUrls);
  if (args.coverUrls.length > MAX_COVERS) return { ok: false, error: `Up to ${MAX_COVERS} screenshots` } as const;
  // New keys must be this hack's own uploads; otherwise removing one later would delete another hack's file.
  if (args.coverUrls.some((u) => !currentUrls.has(u) && !isCoverKeyFor(args.slug, u))) {
    return { ok: false, error: "Invalid screenshot" } as const;
  }

  const toRemove = Array.from(currentUrls).filter((u) => !desiredSet.has(u));

  // Remove rows that are no longer desired
  if (toRemove.length > 0) {
    const { error: delErr } = await supabase
      .from("hack_covers")
      .delete()
      .eq("hack_slug", args.slug)
      .in("url", toRemove);
    if (delErr) return { ok: false, error: delErr.message } as const;
    // Best-effort removal of orphaned files from S3, only inside this hack's folder
    for (const key of toRemove.filter((k) => isCoverKeyFor(args.slug, k))) {
      try {
        await removeObject(COVERS_BUCKET, key);
      } catch (e) {
        // Ignore errors - best effort cleanup
      }
    }
  }

  // Upsert desired rows (insert new and update existing positions/alts)
  if (args.coverUrls.length > 0) {
    // Existing rows keep their pk, which the upsert needs.
    const rows = args.coverUrls.map((url, idx): TablesInsert<"hack_covers"> => ({
      id: existingIdMap.get(url),
      hack_slug: args.slug,
      url,
      position: idx + 1,
      alt: existingAltMap.get(url) || null,
    }));

    const updatedRows = rows.filter((r) => r.id !== undefined);
    const newRows = rows.filter((r) => r.id === undefined);

    if (updatedRows.length > 0) {
      const { error: upErr } = await supabase.from("hack_covers").upsert(updatedRows, { onConflict: "id" });
      if (upErr) return { ok: false, error: upErr.message } as const;
    }

    if (newRows.length > 0) {
      const { error: insErr } = await supabase.from("hack_covers").insert(newRows, { defaultToNull: false });
      if (insErr) return { ok: false, error: insErr.message } as const;
    }

  }

  revalidateTag(`hack:${args.slug}:metadata`, { expire: 0 });
  revalidatePath(`/hack/${args.slug}`);
  if (hack.approved) revalidateDiscoverCatalog();
  return { ok: true } as const;
}


/** Signs an upload for a new version. The key is made here so it can only land in this hack's files. */
export async function presignNewPatchVersion(args: {
  slug: string;
  version: string;
  format: PatchFormat;
  /** Named patches may join an existing version; confirmPatchUploads checks their names are new. */
  allowExistingVersion?: boolean;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  // Ensure hack exists and user has permission
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, permission_from, is_archive")
    .eq("slug", args.slug)
    .maybeSingle();
  if (hErr) return { ok: false, error: hErr.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;

  const permission = await checkPatchEditPermission(hack, user.id, supabase);
  if (permission.error) {
    return { ok: false, error: permission.error } as const;
  }
  if (!permission.canEdit) {
    return { ok: false, error: "Forbidden" } as const;
  }

  if (!args.allowExistingVersion) {
    // Enforce unique version per hack for the single-patch flow
    const { data: existing } = await supabase
      .from("patches")
      .select("id")
      .eq("parent_hack", args.slug)
      .eq("version", args.version)
      .limit(1)
      .maybeSingle();
    if (existing) return { ok: false, error: "That version already exists for this hack." } as const;
  }

  const objectKey = newPatchKey(args.slug, args.version, args.format === "xdelta" ? "xdelta" : "bps");

  // 10 minutes to upload
  const url = await presignedPutObject(PATCHES_BUCKET, objectKey, 60 * 10);

  return { ok: true, presignedUrl: url, objectKey } as const;
}

export async function presignCoverUpload(args: { slug: string; objectKey: string }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  // Ensure hack exists and user has permission
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, permission_from, is_archive")
    .eq("slug", args.slug)
    .maybeSingle();
  if (hErr) return { ok: false, error: hErr.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;

  const permission = await checkEditPermission(hack, user.id, supabase);
  if (!permission.canEdit) {
    return { ok: false, error: "Forbidden" } as const;
  }
  if (!isCoverKeyFor(args.slug, args.objectKey)) return { ok: false, error: "Invalid screenshot path" } as const;

  // 10 minutes to upload
  const url = await presignedPutObject(COVERS_BUCKET, args.objectKey, 60 * 10);

  return { ok: true, presignedUrl: url } as const;
}


/** `verified` marks the creator as verified; `curate` also curates the hack in the same update. */
export async function approveHack(slug: string, { verified, curate }: { verified?: boolean; curate?: boolean } = {}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  // Check if user is admin
  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (!isAdmin) return { ok: false, error: "Forbidden" } as const;

  const serviceClient = await createServiceClient();

  // Check if hack exists
  const { data: hack, error: hErr } = await serviceClient
    .from("hacks")
    .select("slug, approved, title, created_by, submitted_at, current_patch, is_archive, ai_disclosed_at")
    .eq("slug", slug)
    .is("deleted_at", null)
    .maybeSingle();
  if (hErr) return { ok: false, error: hErr.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;
  // Only the creator can submit; a draft isn't in the queue yet.
  if (hack.submitted_at === null) return { ok: false, error: "This hack hasn't been submitted for review yet." } as const;
  if (!hack.approved && !hack.is_archive && hack.current_patch === null) return { ok: false, error: "This hack has no playable patch yet." } as const;
  if (curate && hack.is_archive) return { ok: false, error: "Archives can't be curated." } as const;
  if (curate && hack.ai_disclosed_at === null) return { ok: false, error: "This hack needs an AI label before it can be curated." } as const;

  if (verified === true) {
    const { error: updateErr } = await serviceClient
      .from("profiles")
      .update({ verified: true })
      .eq("id", hack.created_by);
    if (updateErr) {
      // No need to return an error here
      console.error(updateErr);
    }
  }

  // If already approved, return success
  if (hack.approved) {
    revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
    revalidatePath(`/hack/${slug}`);
    revalidateDiscoverCatalog();
    return { ok: true } as const;
  }

  // Approve the hack. The service role, because only it can write the curation columns.
  const now = new Date().toISOString();
  const { error: updateErr } = await serviceClient
    .from("hacks")
    .update({
      approved: true,
      approved_at: now,
      approved_by: user.id,
      ...(curate ? { curated: true, curated_at: now, curated_by: user.id } : {}),
    })
    .eq("slug", slug);

  if (updateErr) return { ok: false, error: updateErr.message } as const;
  // Before the notifications, so a failed one can't leave the page cached as unapproved.
  revalidateDiscoverCatalog();
  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateTag(`hack:${slug}:downloads`, { expire: 0 });
  revalidatePath(`/hack/${slug}`);
  if (curate) await revalidateOtherHacks(serviceClient, hack.created_by, slug);

  try {
    const { data: creatorData, error: creatorError } = await serviceClient.auth.admin.getUserById(hack.created_by);
    const creatorEmail = creatorData?.user?.email;
    if (creatorError || !creatorEmail) {
      console.error("[HackApprove] Failed to get creator email:", creatorError || "No email found");
    } else {
      const html = await renderEmail("hack-approved", {
        title: hack.title,
        slug,
      });
      await sendTransactionalEmail({
        to: creatorEmail,
        subject: `"${hack.title}" has been approved`,
        html,
      });
    }
  } catch (error) {
    console.error("[HackApprove] Failed to send email to creator:", error);
  }

  try {
    const reviewThread = await getHackReviewThread(slug);
    if (reviewThread) {
      await postHackReviewMessage(reviewThread, {
        content: `✅ **${hack.title}** has been approved and is now live on Hackdex.`,
      });
      await approveDiscordReviewThread(reviewThread.discord_thread_id);
    }
  } catch (error) {
    console.error(`[HackReview] Failed to update the approved review thread for ${slug}:`, error);
  }

  if (process.env.DISCORD_WEBHOOK_HACKDEX_HACKS_URL) {
    try {
      const { data: profile } = await serviceClient.from('profiles').select('*').eq('id', hack.created_by).single();
      const displayName = profile?.username ? `@${profile.username}` : user.id;
      const embed: APIEmbed = {
        title: `:tada: ${hack.title} :tada:`,
        description: `A new hack by **${displayName}** is now live!`,
        color: 0x40f56a,
        url: `${process.env.NEXT_PUBLIC_SITE_URL}/hack/${slug}`,
        footer: {
          text: `This message brought to you by Hackdex`
        }
      }
      await sendDiscordMessageEmbed(process.env.DISCORD_WEBHOOK_HACKDEX_HACKS_URL, [
        embed,
      ]);
    } catch (error) {
      console.error(`[HackApprove] Failed to announce ${slug} on Discord:`, error);
    }
  }

  redirect(`/hack/${slug}`);
}

/**
 * Admin-only. Sets whether a hack appears on Discover and the homepage. Only
 * approved, non-archived hacks qualify, and curating one requires an AI label.
 */
export async function setHackCurated(slug: string, curated: boolean) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (!isAdmin) return { ok: false, error: "Forbidden" } as const;

  // The service role: these columns aren't readable with an ordinary session.
  const service = await createServiceClient();
  const { data: hack, error: hackError } = await service
    .from("hacks")
    .select("approved, is_archive, ai_disclosed_at, created_by")
    .eq("slug", slug)
    .is("deleted_at", null)
    .maybeSingle();
  if (hackError) return { ok: false, error: hackError.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;
  if (!hack.approved || hack.is_archive) return { ok: false, error: "Only approved, non-archived hacks can be curated." } as const;
  if (curated && hack.ai_disclosed_at === null) return { ok: false, error: "This hack needs an AI label before it can be curated." } as const;

  const { error: updateError } = await service
    .from("hacks")
    .update(
      curated
        ? { curated: true, curated_at: new Date().toISOString(), curated_by: user.id }
        : { curated: false, curated_at: null, curated_by: null },
    )
    .eq("slug", slug)
    // A repeat from a stale tab shouldn't reset the curation date.
    .eq("curated", !curated);
  if (updateError) return { ok: false, error: updateError.message } as const;

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidatePath(`/hack/${slug}`);
  revalidateDiscoverCatalog();
  await revalidateOtherHacks(service, hack.created_by, slug);
  return { ok: true } as const;
}

/** Refreshes the creator's other hack pages, which list curated hacks under "other hacks by this creator". */
async function revalidateOtherHacks(service: Awaited<ReturnType<typeof createServiceClient>>, createdBy: string, slug: string) {
  const { data: siblings } = await service.from("hacks").select("slug").eq("created_by", createdBy).neq("slug", slug);
  for (const sibling of siblings ?? []) revalidateTag(`hack:${sibling.slug}:metadata`, { expire: 0 });
}

export async function createHackReviewThread(slug: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (!isAdmin) return { ok: false, error: "Forbidden" } as const;

  const serviceClient = await createServiceClient();
  const { data: hack, error: hackError } = await serviceClient
    .from("hacks")
    .select("slug, title, created_by, assigned_admin, is_archive")
    .eq("slug", slug)
    .is("deleted_at", null)
    .maybeSingle();
  if (hackError) return { ok: false, error: hackError.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;
  if (hack.is_archive) {
    return { ok: false, error: "Archive hacks cannot have review threads." } as const;
  }

  try {
    const existingThread = await getHackReviewThread(slug);
    if (existingThread) {
      revalidatePath(`/hack/${slug}`);
      return { ok: true, alreadyExists: true } as const;
    }

    const { data: profile } = await serviceClient
      .from("profiles")
      .select("username")
      .eq("id", hack.created_by)
      .maybeSingle();
    const { data: assignedProfile } = hack.assigned_admin
      ? await serviceClient
        .from("profiles")
        .select("username")
        .eq("id", hack.assigned_admin)
        .maybeSingle()
      : { data: null };
    const reviewThread = await ensureHackReviewThread({
      slug: hack.slug,
      title: hack.title,
      author: profile?.username ? `@${profile.username}` : hack.created_by,
      isClaimed: hack.assigned_admin !== null,
    });
    if (!reviewThread) {
      return {
        ok: false,
        error: "Failed to create the Discord review thread.",
      } as const;
    }
    if (hack.assigned_admin) {
      await postHackReviewMessage(reviewThread, {
        content: `${assignedProfile?.username || "An admin"} has claimed the hack for review.`,
      });
    }

    revalidatePath(`/hack/${slug}`);
    return { ok: true, alreadyExists: false } as const;
  } catch (error) {
    console.error(`[HackReview] Failed to create a review thread for ${slug}:`, error);
    return {
      ok: false,
      error: "Failed to create the Discord review thread.",
    } as const;
  }
}


/**
 * Admin-only soft delete. The row and its files stay, but the hack is gone
 * everywhere: its page 404s for everyone, or permanently redirects to
 * `redirectUrl`. Restoring is a manual database edit (see the
 * hack_soft_delete migration).
 */
export async function deleteHack(args: { slug: string; redirectUrl?: string }) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" } as const;

  const { data: isAdmin } = await supabase.rpc("is_admin");
  if (!isAdmin) return { ok: false, error: "Forbidden" } as const;

  const target = parseHackRedirect(args.redirectUrl ?? "", args.slug);
  if (!target.ok) return target;

  // The service role: RLS won't let anyone write a deleted_at.
  const service = await createServiceClient();
  const { data: hack, error } = await service
    .from("hacks")
    .update({
      deleted_at: new Date().toISOString(),
      deleted_by: user.id,
      redirect_url: target.url,
    })
    .eq("slug", args.slug)
    .is("deleted_at", null)
    .select("approved, created_by")
    .maybeSingle();
  if (error) return { ok: false, error: error.message } as const;
  if (!hack) return { ok: false, error: "Hack not found" } as const;

  revalidateTag(`hack:${args.slug}:metadata`, { expire: 0 });
  revalidateTag(`hack:${args.slug}:downloads`, { expire: 0 });
  revalidatePath(`/hack/${args.slug}`);
  if (hack.approved) {
    revalidateDiscoverCatalog();
    // The creator's other pages list this one under "other hacks by this creator".
    const { data: siblings } = await service.from("hacks").select("slug").eq("created_by", hack.created_by).neq("slug", args.slug);
    for (const { slug } of siblings ?? []) revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  }
  return { ok: true } as const;
}
