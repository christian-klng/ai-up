"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertAdmin, assertPagesAdmin } from "@/server/auth/session";
import { createArea, deleteArea, moveArea, updateArea } from "@/server/domain/knowledge";
import { setCollectionPublic } from "@/server/domain/posts";
import { isAreaIconKey } from "@/components/knowledge/area-icon";
import { COLLECTION_LAYOUTS, COLLECTION_SORTS } from "@/lib/collection-layouts";

export type AreaFormState = { status: "idle" } | { status: "saved"; slug: string } | { status: "error"; code: "nameRequired" | "purposeRequired" | "unexpected" };

const schema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(2).max(80),
  purpose: z.string().trim().min(5).max(2000),
  description: z.string().trim().max(2000).optional(),
  icon: z.string().refine(isAreaIconKey).catch("book"),
  layout: z.enum(COLLECTION_LAYOUTS).catch("grid"),
  sortMode: z.enum(COLLECTION_SORTS).catch("updated"),
  votingEnabled: z.boolean(),
});

export async function saveAreaAction(_prev: AreaFormState, formData: FormData): Promise<AreaFormState> {
  const admin = await assertAdmin();
  const parsed = schema.safeParse({
    id: formData.get("id") || undefined,
    name: formData.get("name"),
    purpose: formData.get("purpose"),
    description: formData.get("description") || undefined,
    icon: formData.get("icon") ?? "book",
    layout: formData.get("layout") ?? "grid",
    sortMode: formData.get("sortMode") ?? "updated",
    votingEnabled: formData.get("votingEnabled") === "on",
  });
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return { status: "error", code: field === "purpose" ? "purposeRequired" : field === "name" ? "nameRequired" : "unexpected" };
  }
  const { id, ...input } = parsed.data;
  const area = id ? await updateArea(admin.communityId, id, input, admin.id) : await createArea(admin.communityId, input, admin.id);
  if (!area) return { status: "error", code: "unexpected" };
  revalidatePath("/", "layout");
  return { status: "saved", slug: area.slug };
}

export async function deleteAreaAction(id: string): Promise<{ ok: boolean; reason?: "notEmpty" }> {
  const admin = await assertAdmin();
  const ok = await deleteArea(admin.communityId, id, admin.id);
  if (ok) revalidatePath("/", "layout");
  return ok ? { ok } : { ok, reason: "notEmpty" };
}

export async function moveAreaAction(id: string, direction: "up" | "down"): Promise<void> {
  const admin = await assertAdmin();
  await moveArea(admin.communityId, id, direction);
  revalidatePath("/", "layout");
}

/** Clears a collection for posts sections on public pages (only communities that own public pages). */
export async function setCollectionPublicAction(id: string, value: boolean): Promise<{ ok: boolean }> {
  const admin = await assertPagesAdmin();
  const row = await setCollectionPublic(admin.communityId, z.string().uuid().parse(id), value, admin.id);
  if (row) revalidatePath("/", "layout");
  return { ok: Boolean(row) };
}
