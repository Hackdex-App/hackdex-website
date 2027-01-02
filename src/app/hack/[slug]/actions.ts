"use server";

import { createClient, createServiceClient } from "@/utils/supabase/server";
import { objectExists, presignedGetObject, presignedPutObject, PATCHES_BUCKET } from "@/utils/storage/server";
import { buildPatchDownloadUrl } from "@/utils/patches/patch-download-url";
import { isInformationalArchiveHack, canEditAsCreator, canEditAsAdmin } from "@/utils/hack";
import { sendDiscordMessageEmbed } from "@/utils/discord";
import { headers } from "next/headers";
import { validateEmail } from "@/utils/auth";
import { revalidatePath, revalidateTag } from "next/cache";
import { Database, Constants } from "@/types/db";
import { getPatcherSelectablePatches, hackDisablesCustomPatcher } from "@/utils/patches/patcher-selectable-patches";
import { normalizePatchInfo, normalizePatchLabel, PATCH_INFO_MAX_LENGTH, PATCH_LABEL_MAX_LENGTH } from "@/utils/patches/patch-variant";
import { getHackBaseRomIds } from "@/utils/hacks/save-base-roms";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CUSTOM_VERSION_NAME_MAX_LENGTH } from "@/utils/patches/hack-display-version";
import { revalidateDiscoverCatalog } from "@/app/discover/revalidate";
import { isPatchKeyFor, newPatchKey } from "@/utils/storageKeys";
import type { PatchFormat } from "@/utils/patching";

const PATCHES_DOWNLOAD_PERMISSION_VALUES = Constants.public.Enums[
  "Patches Download Permission"
] as readonly Database["public"]["Enums"]["Patches Download Permission"][];

/** Whether `patch` is current_patch or another patch of the same version (a multi-source hack's other ROMs). */
async function isCurrentVersionPatchId(
  supabase: SupabaseClient<Database>,
  currentPatchId: number,
  patch: { id: number; version: string },
): Promise<boolean> {
  if (patch.id === currentPatchId) return true;
  const { data: currentPatch } = await supabase
    .from("patches")
    .select("version")
    .eq("id", currentPatchId)
    .maybeSingle();
  return !!currentPatch && currentPatch.version === patch.version;
}

type GetSignedPatchUrlResult = {
  ok: true;
  url: string;
  format: Database["public"]["Enums"]["Patch Format"];
} | {
  ok: false;
  error: string;
};

export async function getSignedPatchUrl(
  slug: string,
  options?: {
    patchId?: number;
  }
): Promise<GetSignedPatchUrlResult> {
  const supabase = await createClient();

  // Get user for permission check
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Fetch hack to validate it exists
  const { data: hack, error: hackError } = await supabase
    .from("hacks")
    .select("slug, approved, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();

  if (hackError || !hack) {
    return { ok: false, error: "Hack not found" };
  }

  // Check if hack is approved or user has permission (owner or admin)
  const canEdit = !!user && user.id === (hack.created_by as string);
  let isAdmin = false;

  if (!hack.approved && !canEdit) {
    const { data: admin } = await supabase.rpc("is_admin");
    isAdmin = !!admin;
    if (!isAdmin) {
      return { ok: false, error: "Hack not found" };
    }
  }

  // Check if this is an Informational Archive hack (no patch available)
  if (isInformationalArchiveHack(hack)) {
    return { ok: false, error: "Archive hacks do not have patch files available" };
  }

  // Get selectable patches and validate selected patch id
  const { selectablePatches } = await getPatcherSelectablePatches(supabase, slug, hack.current_patch);
  const allowedPatchIds = new Set(selectablePatches.map((patch) => patch.id));
  const selectedPatchId = options?.patchId ?? hack.current_patch;

  if (selectedPatchId === null || !allowedPatchIds.has(selectedPatchId)) {
    return { ok: false, error: "Patch not available" };
  }

  // Fetch patch info
  const { data: patch, error: patchError } = await supabase
    .from("patches")
    .select("id, bucket, filename, parent_hack, published, archived, format")
    .eq("id", selectedPatchId)
    .maybeSingle();

  if (patchError || !patch) {
    return { ok: false, error: "Patch not found" };
  }

  if (patch.parent_hack !== slug || !patch.published || patch.archived) {
    return { ok: false, error: "Patch not found" };
  }

  try {
    const workerUrl = buildPatchDownloadUrl(patch.filename);
    if (workerUrl) {
      return { ok: true, url: workerUrl, format: patch.format };
    }
    const bucket = patch.bucket || PATCHES_BUCKET;
    const signedUrl = await presignedGetObject(bucket, patch.filename, 60 * 5);
    return { ok: true, url: signedUrl, format: patch.format };
  } catch (error) {
    console.error("Error signing patch URL:", error);
    return { ok: false, error: "Failed to generate download URL" };
  }
}

export async function updatePatchDownloadCount(patchId: number, deviceIdObscured: string[]): Promise<{ ok: true; didIncrease: boolean } | { ok: false; error: string }> {
  if (deviceIdObscured.length !== 5) {
    return { ok: false, error: "Invalid device ID" };
  }
  const deviceId = deviceIdObscured.join("-");
  const supabase = await createClient();
  const { error: updateError } = await supabase
    .from("patch_downloads")
    .insert({ patch: patchId, device_id: deviceId });
  if (updateError) {
    if ('code' in updateError && (updateError.code === '23505' || /duplicate|unique/i.test(updateError.message))) {
      return { ok: true, didIncrease: false };
    }
    return { ok: false, error: updateError.message };
  }
  return { ok: true, didIncrease: true };
}

export async function submitHackReport(data: {
  slug: string;
  reportType: "hateful" | "harassment" | "misleading" | "stolen";
  details: string | null;
  email: string | null;
  isImpersonating: boolean | null;
}): Promise<{ error: string | null }> {
  const supabase = await createClient();

  // Validate hack exists
  const { data: hack, error: hackError } = await supabase
    .from("hacks")
    .select("slug, title")
    .eq("slug", data.slug)
    .maybeSingle();

  if (hackError || !hack) {
    return { error: "Hack not found" };
  }

  // Validate email if provided
  if (data.email?.trim()) {
    const emailLower = data.email.trim().toLowerCase();
    const { error: emailError } = validateEmail(emailLower);
    if (emailError) {
      return { error: emailError };
    }
  }

  // Validate required fields
  if (data.reportType === "stolen" && !data.email?.trim()) {
    return { error: "Email is required for stolen hack reports" };
  }

  if (!data.details?.trim()) {
    return { error: "Details are required for hack reports" };
  }

  // Build hack URL
  const hdrs = await headers();
  const siteBase = process.env.NEXT_PUBLIC_SITE_URL ? process.env.NEXT_PUBLIC_SITE_URL.replace(/\/$/, "") : "";
  const proto = siteBase ? "" : (hdrs.get("x-forwarded-proto") || "https");
  const host = siteBase ? "" : (hdrs.get("host") || "");
  const baseUrl = siteBase || (proto && host ? `${proto}://${host}` : "");
  const hackUrl = baseUrl ? `${baseUrl}/hack/${data.slug}` : `/hack/${data.slug}`;

  // Format report type for display
  const reportTypeLabels: Record<typeof data.reportType, string> = {
    hateful: "Hateful Content",
    harassment: "Harassment",
    misleading: "Misleading",
    stolen: "My Hack Was Stolen",
  };

  // Build Discord embed fields
  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    {
      name: "Report Type",
      value: reportTypeLabels[data.reportType],
      inline: false,
    },
    {
      name: "Hack",
      value: `[${hack.title}](${hackUrl})`,
      inline: false,
    },
  ];

  if (data.details) {
    fields.push({
      name: "Details",
      value: data.details.length > 1000 ? data.details.substring(0, 1000) + "..." : data.details,
      inline: false,
    });
  }

  if (data.email?.trim()) {
    fields.push({
      name: "Contact Email",
      value: data.email.trim().toLowerCase(),
      inline: false,
    });
  }

  if (data.reportType === "stolen") {
    if (data.isImpersonating !== null) {
      fields.push({
        name: "Is Uploader Impersonating?",
        value: data.isImpersonating ? "Yes" : "No",
        inline: true,
      });
    }
  }

  // Send Discord webhook
  if (process.env.DISCORD_WEBHOOK_ADMIN_REPORTS_URL) {
    try {
      await sendDiscordMessageEmbed(process.env.DISCORD_WEBHOOK_ADMIN_REPORTS_URL, [
        {
          title: "Hack Report",
          description: `A new report has been submitted for [${hack.title}](${hackUrl})`,
          color: 0xff6b6b, // Red color for reports
          fields,
          footer: {
            text: `Hack Slug: ${data.slug}`,
          },
          timestamp: new Date().toISOString(),
        },
      ]);
    } catch (error) {
      console.error("Error sending Discord webhook:", error);
      return { error: "Failed to submit report. Please try again later." };
    }
  }

  return { error: null };
}

export async function getPatchDownloadUrl(patchId: number): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const supabase = await createClient();

  // Fetch patch info with parent_hack
  const { data: patch, error: patchError } = await supabase
    .from("patches")
    .select("id, bucket, filename, published, archived, parent_hack, version")
    .eq("id", patchId)
    .maybeSingle();

  if (patchError || !patch) {
    return { ok: false, error: "Patch not found" };
  }

  if (!patch.parent_hack) {
    return { ok: false, error: "Patch not found" };
  }

  const { data: hack, error: hackError } = await supabase
    .from("hacks")
    .select("slug, created_by, original_author, is_archive, current_patch, patches_download_permission")
    .eq("slug", patch.parent_hack)
    .maybeSingle();

  if (hackError || !hack) {
    return { ok: false, error: "Hack not found" };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const isEditor =
    !!user &&
    (canEditAsCreator(hack, user.id) || (await canEditAsAdmin(hack, user.id, supabase)));

  // Only allow downloading published, non-archived patches (unless user can edit)
  if (!patch.published || patch.archived) {
    if (!isEditor) {
      return { ok: false, error: "Unauthorized" };
    }
  } else if (!isEditor) {
    const permission = hack.patches_download_permission;
    if (permission === "None") {
      return { ok: false, error: "Unauthorized" };
    }
    if (permission === "Current") {
      const { savedPatchIds, selectablePatches } = await getPatcherSelectablePatches(supabase, hack.slug, hack.current_patch);
      if (savedPatchIds.length === 0) { // Latest Patcher Mode is active
        // Every patch of the current version counts as current (multi-source hacks have one per base ROM).
        if (hack.current_patch == null || !(await isCurrentVersionPatchId(supabase, hack.current_patch, patch))) {
          return { ok: false, error: "Unauthorized" };
        }
      } else { // Custom Patcher Mode is active
        const allowedPatchIds = new Set(selectablePatches.map((p) => p.id));
        if (!allowedPatchIds.has(patch.id)) {
          return { ok: false, error: "Unauthorized" };
        }
      }
    }
    // "All": published + non-archived already satisfied
  }

  try {
    const workerUrl = buildPatchDownloadUrl(patch.filename);
    if (workerUrl) {
      return { ok: true, url: workerUrl };
    }
    const bucket = patch.bucket || PATCHES_BUCKET;
    const signedUrl = await presignedGetObject(bucket, patch.filename, 60 * 5);
    return { ok: true, url: signedUrl };
  } catch (error) {
    console.error("Error signing patch URL:", error);
    return { ok: false, error: "Failed to generate download URL" };
  }
}

export async function updatePatchesDownloadPermission(
  slug: string,
  permission: Database["public"]["Enums"]["Patches Download Permission"],
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!PATCHES_DOWNLOAD_PERMISSION_VALUES.includes(permission)) {
    return { ok: false, error: "Invalid permission" };
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("hacks")
    .update({ patches_download_permission: permission })
    .eq("slug", slug);

  if (updateErr) return { ok: false, error: updateErr.message };

  revalidatePath(`/hack/${slug}/versions`);
  return { ok: true };
}

export async function archivePatchVersion(slug: string, patchId: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, version")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Cannot archive current_patch, or any other patch of the current version
  if (hack.current_patch !== null && await isCurrentVersionPatchId(supabase, hack.current_patch, patch)) {
    return { ok: false, error: "Cannot archive the current patch version" };
  }

  const { data: customRows, error: customErr } = await supabase
    .from("hack_patcher_patches")
    .select("patch_id")
    .eq("hack_slug", slug);
  if (customErr) return { ok: false, error: customErr.message };

  const isInCustomList = (customRows || []).some((row) => row.patch_id === patchId);
  if (isInCustomList && (customRows?.length || 0) <= 2) {
    return {
      ok: false,
      error: "This is one of the last 2 versions in the Custom patcher list. Switch to Latest published patch or add another Custom version before archiving it.",
    };
  }

  // Archive the patch
  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ archived: true, archived_at: new Date().toISOString() })
    .eq("id", patchId);

  if (updateErr) return { ok: false, error: updateErr.message };

  if (isInCustomList) {
    const { error: deleteErr } = await serviceClient
      .from("hack_patcher_patches")
      .delete()
      .eq("hack_slug", slug)
      .eq("patch_id", patchId);
    if (deleteErr) return { ok: false, error: deleteErr.message };
  }

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}`);
  revalidatePath(`/hack/${slug}/versions`);
  return { ok: true };
}

export async function restorePatchVersion(slug: string, patchId: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Restore the patch (un-archive)
  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ archived: false, archived_at: null })
    .eq("id", patchId);

  if (updateErr) return { ok: false, error: updateErr.message };

  revalidatePath(`/hack/${slug}/versions`);
  return { ok: true };
}

export async function rollbackToVersion(slug: string, patchId: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack and get its created_at
  const { data: rollbackPatch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, created_at")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !rollbackPatch || rollbackPatch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Update current_patch
  // current_patch is server-only in the database.
  const { error: updateHackErr } = await (await createServiceClient())
    .from("hacks")
    .update({ current_patch: patchId })
    .eq("slug", slug);
  if (updateHackErr) return { ok: false, error: updateHackErr.message };

  // Unpublish all patches created after the rollback patch
  const serviceClient = await createServiceClient();
  const { error: unpubErr } = await serviceClient
    .from("patches")
    .update({ published: false })
    .eq("parent_hack", slug)
    .gt("created_at", rollbackPatch.created_at);

  if (unpubErr) return { ok: false, error: unpubErr.message };

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}/versions`);
  revalidatePath(`/hack/${slug}`);
  return { ok: true };
}

export async function updatePatchChangelog(slug: string, patchId: number, changelog: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Update changelog
  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ changelog: changelog.trim() || null })
    .eq("id", patchId);

  if (updateErr) return { ok: false, error: updateErr.message };

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidatePath(`/hack/${slug}/versions`);
  revalidatePath(`/hack/${slug}/changelog`);
  return { ok: true };
}

export async function updatePatchVersion(slug: string, patchId: number, version: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, version")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Trim and validate version
  const trimmedVersion = version.trim();
  if (!trimmedVersion) {
    return { ok: false, error: "Version cannot be empty" };
  }

  // If version hasn't changed, return success
  if (patch.version === trimmedVersion) {
    return { ok: true };
  }

  // Check if version already exists for this hack (excluding current patch)
  const { data: existing, error: vErr } = await supabase
    .from("patches")
    .select("id")
    .eq("parent_hack", slug)
    .eq("version", trimmedVersion)
    .neq("id", patchId)
    .limit(1)
    .maybeSingle();
  if (vErr) return { ok: false, error: vErr.message };
  if (existing) return { ok: false, error: "That version already exists for this hack." };

  // Update version. A version's named patches move together, so renaming one never splits the version.
  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ version: trimmedVersion, updated_at: new Date().toISOString() })
    .eq("parent_hack", slug)
    .eq("version", patch.version);

  if (updateErr?.code === "23505") return { ok: false, error: "That version already exists for this hack." };
  if (updateErr) return { ok: false, error: updateErr.message };

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}/versions`);
  revalidatePath(`/hack/${slug}`);
  return { ok: true };
}

/** Edits a patch's player-facing name and note (and the ROM it applies to, which must be one of the hack's). */
export async function updatePatchVariant(
  slug: string,
  patchId: number,
  args: { label?: string | null; info?: string | null; base_rom?: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive, base_rom")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, version, label")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  const nextLabel = args.label !== undefined ? (normalizePatchLabel(args.label) || null) : undefined;
  const nextInfo = args.info !== undefined ? (normalizePatchInfo(args.info) || null) : undefined;
  const nextBaseRom = args.base_rom !== undefined ? (args.base_rom?.trim() || null) : undefined;

  if (nextLabel && nextLabel.length > PATCH_LABEL_MAX_LENGTH) {
    return { ok: false, error: `Patch names must be ${PATCH_LABEL_MAX_LENGTH} characters or fewer.` };
  }
  if (nextInfo && nextInfo.length > PATCH_INFO_MAX_LENGTH) {
    return { ok: false, error: `Patch information must be ${PATCH_INFO_MAX_LENGTH} characters or fewer.` };
  }
  if (nextBaseRom && !(await getHackBaseRomIds(supabase, slug, hack.base_rom)).includes(nextBaseRom)) {
    return { ok: false, error: "Choose one of this hack's base ROMs." };
  }

  // Patch names tell a version's patches apart, so they stay unique within it.
  const { data: siblings, error: sErr } = await supabase
    .from("patches")
    .select("label")
    .eq("parent_hack", slug)
    .eq("version", patch.version)
    .neq("id", patchId);
  if (sErr) return { ok: false, error: sErr.message };
  if (nextLabel !== undefined) {
    if (!nextLabel && (siblings || []).length > 0) {
      return { ok: false, error: "Each patch in a version with more than one needs a name." };
    }
    if ((siblings || []).some((row) => normalizePatchLabel(row.label).toLowerCase() === (nextLabel ?? "").toLowerCase())) {
      return { ok: false, error: "Another patch already uses that name for this version." };
    }
  }

  const serviceClient = await createServiceClient();
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({
      ...(nextLabel !== undefined ? { label: nextLabel } : {}),
      ...(nextInfo !== undefined ? { info: nextInfo } : {}),
      ...(nextBaseRom !== undefined ? { base_rom: nextBaseRom } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", patchId);
  if (updateErr?.code === "23505") return { ok: false, error: "Another patch already uses that name for this version." };
  if (updateErr) return { ok: false, error: updateErr.message };

  revalidateTag(`hack:${slug}:metadata`);
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}/versions`);
  revalidatePath(`/hack/${slug}`);
  return { ok: true };
}

export async function publishPatchVersion(slug: string, patchId: number): Promise<{ ok: true; willBecomeCurrent?: boolean } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack and get its created_at
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, created_at, version")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Check if hack has any patches in hack_patcher_patches
  const { data: patcherPatches, error: ppErr } = await supabase
    .from("hack_patcher_patches")
    .select("patch_id")
    .eq("hack_slug", slug);
  if (ppErr) return { ok: false, error: ppErr.message };

  // Check if this patch is newer than current_patch, but only if there are no patcher patches
  let willBecomeCurrent = false;
  const serviceClient = await createServiceClient();
  if (patcherPatches.length === 0) {
    if (hack.current_patch) {
      const { data: currentPatch } = await serviceClient
        .from("patches")
        .select("created_at")
        .eq("id", hack.current_patch)
        .maybeSingle();
      if (currentPatch && new Date(patch.created_at) > new Date(currentPatch.created_at)) {
        willBecomeCurrent = true;
      }
    } else {
      willBecomeCurrent = true;
    }
  }

  // Publish the patch, along with the rest of its version: a version's named patches go live together.
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ published: true, published_at: new Date().toISOString() })
    .eq("parent_hack", slug)
    .eq("version", patch.version)
    .eq("archived", false)
    .eq("published", false);
  if (updateErr) return { ok: false, error: updateErr.message };

  // If newer than current_patch and no patcher patches, update current_patch
  if (willBecomeCurrent) {
    const { error: updateHackErr } = await serviceClient
      .from("hacks")
      .update({ current_patch: patchId })
      .eq("slug", slug);
    if (updateHackErr) return { ok: false, error: updateHackErr.message };
  }

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}/versions`);
  revalidatePath(`/hack/${slug}`);
  return { ok: true, willBecomeCurrent };
}

/** Signs a replacement upload for an existing version; the key is made here, inside this hack's files. */
export async function reuploadPatchVersion(
  slug: string,
  patchId: number,
  format: PatchFormat
): Promise<{ ok: true; presignedUrl: string; objectKey: string } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack, filename, version")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Generate presigned URL for upload
  const objectKey = newPatchKey(slug, `${patch.version ?? "patch"}-reupload`, format === "xdelta" ? "xdelta" : "bps");
  const url = await presignedPutObject(PATCHES_BUCKET, objectKey, 60 * 10);

  // Update patch filename after upload (caller should handle the actual upload and update)
  return { ok: true, presignedUrl: url, objectKey };
}

export async function confirmReuploadPatchVersion(
  slug: string,
  patchId: number,
  objectKey: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Verify patch belongs to this hack
  const { data: patch, error: pErr } = await supabase
    .from("patches")
    .select("id, parent_hack")
    .eq("id", patchId)
    .maybeSingle();
  if (pErr || !patch || patch.parent_hack !== slug) {
    return { ok: false, error: "Patch not found" };
  }

  // Only a key reuploadPatchVersion signed for this hack.
  if (!isPatchKeyFor(slug, objectKey)) return { ok: false, error: "Invalid patch upload" };
  if (!(await objectExists(PATCHES_BUCKET, objectKey))) return { ok: false, error: "The patch didn't finish uploading. Please try again." };

  // Update patch filename and format (derived from object key extension)
  const format = objectKey.toLowerCase().endsWith(".xdelta") ? "xdelta" : "bps";
  const serviceClient = await createServiceClient();
  const { count: keyUses } = await serviceClient.from("patches").select("id", { count: "exact", head: true }).eq("filename", objectKey);
  if (keyUses) return { ok: false, error: "That upload was already used. Please upload again." };
  const { error: updateErr } = await serviceClient
    .from("patches")
    .update({ filename: objectKey, format, updated_at: new Date().toISOString() })
    .eq("id", patchId);

  if (updateErr) return { ok: false, error: updateErr.message };

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidatePath(`/hack/${slug}/versions`);
  return { ok: true };
}

export async function updatePatcherSelectablePatches(
  slug: string,
  patchIds: number[],
  customVersionName?: string | null,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Unauthorized" };

  // Fetch hack and verify permissions
  const { data: hack, error: hErr } = await supabase
    .from("hacks")
    .select("slug, created_by, current_patch, original_author, is_archive")
    .eq("slug", slug)
    .maybeSingle();
  if (hErr || !hack) return { ok: false, error: "Hack not found" };

  // Check permissions: creator first (optimization), then admin
  if (!canEditAsCreator(hack, user.id)) {
    const editableAsAdmin = await canEditAsAdmin(hack, user.id, supabase);
    if (!editableAsAdmin) {
      return { ok: false, error: "Forbidden" };
    }
  }

  // Dedupe patch ids
  const uniquePatchIds = [...new Set(patchIds)];
  // Named patches already give players a choice; a custom list on top would mix versions and ROMs.
  if (uniquePatchIds.length > 0 && await hackDisablesCustomPatcher(supabase, slug)) {
    return { ok: false, error: "Custom patcher versions are not available for multi-source hacks." };
  }
  const trimmedCustomVersionName = customVersionName?.trim() || undefined;

  if (uniquePatchIds.length > 0) {
    if (!trimmedCustomVersionName) {
      return { ok: false, error: "Custom version name is required." };
    }
    if (trimmedCustomVersionName.length > CUSTOM_VERSION_NAME_MAX_LENGTH) {
      return { ok: false, error: "Custom version name must be 12 characters or fewer." };
    }
  }

  if (uniquePatchIds.length > 0) {
    // Verify patches belong to this hack
    const { data: patches, error: pErr } = await supabase
      .from("patches")
      .select("id, parent_hack, published, archived")
      .in("id", uniquePatchIds)
      .eq("parent_hack", slug);
    if (pErr || patches.length !== uniquePatchIds.length) return { ok: false, error: "One or more patches do not belong to this hack" };

    // Verify patches are not archived
    const archivedPatches = patches.filter((patch) => patch.archived);
    if (archivedPatches.length > 0) return { ok: false, error: "One or more patches are archived" };

    const unpublishedPatchIds = patches.filter((patch) => !patch.published).map((patch) => patch.id);
    if (unpublishedPatchIds.length > 0) {
      const serviceClient = await createServiceClient();
      const { error: publishErr } = await serviceClient
        .from("patches")
        .update({ published: true, published_at: new Date().toISOString() })
        .in("id", unpublishedPatchIds);
      if (publishErr) return { ok: false, error: publishErr.message };
    }
  }

  // Replace patcher patches
  const { error: replaceErr } = await supabase.rpc("replace_hack_patcher_patches", {
    p_hack_slug: slug,
    p_patch_ids: uniquePatchIds,
    p_custom_version_name: uniquePatchIds.length > 0 ? trimmedCustomVersionName : undefined,
  });
  if (replaceErr) return { ok: false, error: replaceErr.message };

  revalidateTag(`hack:${slug}:metadata`, { expire: 0 });
  revalidateDiscoverCatalog();
  revalidatePath(`/hack/${slug}`);
  revalidatePath(`/hack/${slug}/versions`);

  return { ok: true };
}

export interface PatchDownloadEventInput {
  patchId: number | null;
  hackSlug: string;
  stage: "signed_url" | "fetch" | "patch";
  outcome: "success" | "failure";
  errorName?: string | null;
  errorMessage?: string | null;
  online?: boolean | null;
  nextHopProtocol?: string | null;
  transferSize?: number | null;
  durationMs?: number | null;
  timingEntryPresent?: boolean | null;
  probeSameOrigin?: "ok" | "failed" | "timeout" | "skipped" | null;
  probePatchHost?: "ok" | "failed" | "timeout" | "skipped" | null;
  failurePhase?: "request" | "response" | "body" | null;
  responseStatus?: number | null;
  contentLength?: number | null;
  contentEncoding?: string | null;
  contentType?: string | null;
  encodedBodySize?: number | null;
  decodedBodySize?: number | null;
  pageOrigin?: string | null;
  correlationId?: string | null;
  sampleRate?: number | null;
  resumeCount?: number | null;
  receivedBytes?: number | null;
}

const PATCH_DOWNLOAD_STAGES = new Set(["signed_url", "fetch", "patch"]);
const PATCH_DOWNLOAD_OUTCOMES = new Set(["success", "failure"]);
const PATCH_DOWNLOAD_PROBE_RESULTS = new Set(["ok", "failed", "timeout", "skipped"]);
const PATCH_DOWNLOAD_FAILURE_PHASES = new Set(["request", "response", "body"]);
const HACK_SLUG_MAX_LENGTH = 200;
const HACK_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEV_CORRELATION_ID_PATTERN = /^dev-\d+$/;

function truncate(value: string | null | undefined, max: number): string | null {
  if (value == null) return null;
  return value.length <= max ? value : value.slice(0, max);
}

function sanitizeHackSlug(value: string | null | undefined): string | null {
  const slug = truncate(value, HACK_SLUG_MAX_LENGTH);
  if (slug == null || !HACK_SLUG_PATTERN.test(slug)) return null;
  return slug;
}

function sanitizePatchId(value: number | null | undefined): number | null {
  if (value == null || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function sanitizeNonNegativeFinite(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function sanitizeProbe(
  value: string | null | undefined,
): "ok" | "failed" | "timeout" | "skipped" | null {
  if (value == null || !PATCH_DOWNLOAD_PROBE_RESULTS.has(value)) return null;
  return value as "ok" | "failed" | "timeout" | "skipped";
}

function sanitizeFailurePhase(
  value: string | null | undefined,
): "request" | "response" | "body" | null {
  if (value == null || !PATCH_DOWNLOAD_FAILURE_PHASES.has(value)) return null;
  return value as "request" | "response" | "body";
}

function sanitizeResponseStatus(value: number | null | undefined): number | null {
  if (value == null || !Number.isInteger(value) || value < 100 || value > 599) return null;
  return value;
}

function sanitizeNonNegativeInteger(value: number | null | undefined): number | null {
  if (value == null || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function sanitizeSampleRate(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0 || value > 1) return null;
  return value;
}

function sanitizePageOrigin(value: string | null | undefined): string | null {
  const origin = truncate(value, 200);
  if (origin == null) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin) return null;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return origin;
  } catch {
    return null;
  }
}

function sanitizeCorrelationId(value: string | null | undefined): string | null {
  const id = truncate(value?.trim(), 64);
  if (id == null || id.length === 0) return null;
  if (UUID_PATTERN.test(id) || DEV_CORRELATION_ID_PATTERN.test(id)) return id;
  return null;
}

export async function reportPatchDownloadEvent(
  input: PatchDownloadEventInput,
): Promise<{ ok: boolean }> {
  try {
    if (!PATCH_DOWNLOAD_STAGES.has(input.stage) || !PATCH_DOWNLOAD_OUTCOMES.has(input.outcome)) {
      return { ok: false };
    }

    const hdrs = await headers();
    const userAgent = truncate(hdrs.get("user-agent"), 400);
    const country = truncate(
      hdrs.get("x-vercel-ip-country") ?? hdrs.get("cf-ipcountry") ?? null,
      10,
    );

    const supabase = await createServiceClient();
    const { error } = await supabase.from("patch_download_events").insert({
      patch: sanitizePatchId(input.patchId),
      hack_slug: sanitizeHackSlug(input.hackSlug),
      stage: input.stage,
      outcome: input.outcome,
      error_name: truncate(input.errorName, 100),
      error_message: truncate(input.errorMessage, 500),
      online: input.online ?? null,
      user_agent: userAgent,
      next_hop_protocol: truncate(input.nextHopProtocol, 50),
      transfer_size: sanitizeNonNegativeFinite(input.transferSize),
      duration_ms: sanitizeNonNegativeFinite(input.durationMs),
      timing_entry_present: input.timingEntryPresent ?? null,
      probe_same_origin: sanitizeProbe(input.probeSameOrigin),
      probe_patch_host: sanitizeProbe(input.probePatchHost),
      country,
      failure_phase: sanitizeFailurePhase(input.failurePhase),
      response_status: sanitizeResponseStatus(input.responseStatus),
      content_length: sanitizeNonNegativeInteger(input.contentLength),
      content_encoding: truncate(input.contentEncoding, 100),
      content_type: truncate(input.contentType, 200),
      encoded_body_size: sanitizeNonNegativeInteger(input.encodedBodySize),
      decoded_body_size: sanitizeNonNegativeInteger(input.decodedBodySize),
      page_origin: sanitizePageOrigin(input.pageOrigin),
      correlation_id: sanitizeCorrelationId(input.correlationId),
      sample_rate: sanitizeSampleRate(input.sampleRate),
      resume_count: sanitizeNonNegativeInteger(input.resumeCount),
      received_bytes: sanitizeNonNegativeInteger(input.receivedBytes),
    });

    if (error) {
      console.error("reportPatchDownloadEvent", error);
      return { ok: false };
    }

    return { ok: true };
  } catch (e) {
    console.error("reportPatchDownloadEvent", e);
    return { ok: false };
  }
}
