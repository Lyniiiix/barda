import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { db, photoDir, row } from "@/lib/db";
import { kindOf } from "@/lib/codes";
import { PhotoError, fetchImage, prepareImage, storePhoto } from "@/lib/photos";

export const dynamic = "force-dynamic";

const MAX = 3 * 1024 * 1024; // le client redimensionne déjà ; garde-fou serveur

const TYPES: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif",
};

const mimeOf = (name: string) =>
  Object.entries(TYPES).find(([, ext]) => name.endsWith(`.${ext}`))?.[0] ?? "image/jpeg";

function photoOf(code: string): string | null {
  const r = db.prepare("SELECT photo FROM items WHERE code = ?").get(code);
  const name = r ? row<{ photo: string }>(r).photo : "";
  return name || null;
}

export async function GET(_req: Request, ctx: { params: Promise<{ code: string }> }) {
  const { code } = await ctx.params;
  const name = photoOf(code.toUpperCase());
  if (!name) return new Response("pas de photo", { status: 404 });
  try {
    const buf = await readFile(join(photoDir(), name));
    return new Response(buf, {
      headers: { "content-type": mimeOf(name), "cache-control": "private, max-age=86400" },
    });
  } catch {
    return new Response("introuvable", { status: 404 });
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ code: string }> }) {
  const { code: raw } = await ctx.params;
  const code = raw.toUpperCase();
  if (kindOf(code) !== "item") return NextResponse.json({ error: "code invalide" }, { status: 400 });

  const body = await req.json().catch(() => null);
  const credit = typeof body?.credit === "string" ? body.credit.slice(0, 120) : "";

  try {
    if (typeof body?.url === "string" && body.url) {
      // Une image trouvée par son adresse n'est jamais l'objet lui-même.
      const img = await prepareImage(await fetchImage(body.url));
      await storePhoto(code, img.buf, img.ext, { origin: "illustration", source: body.url, credit });

      // Unsplash demande de signaler l'usage réel d'une photo. On le fait sans
      // bloquer : si l'appel échoue, la photo est quand même enregistrée.
      if (typeof body?.telechargement === "string" && process.env.UNSPLASH_ACCESS_KEY) {
        void fetch(body.telechargement, {
          headers: { authorization: `Client-ID ${process.env.UNSPLASH_ACCESS_KEY}` },
          signal: AbortSignal.timeout(8_000),
        }).catch(() => {});
      }
    } else {
      const dataUrl = typeof body?.photo === "string" ? body.photo : "";
      if (!dataUrl.startsWith("data:image/jpeg;base64,")) {
        return NextResponse.json({ error: "photo attendue en JPEG" }, { status: 400 });
      }
      const buf = Buffer.from(dataUrl.split(",")[1] ?? "", "base64");
      if (buf.length === 0 || buf.length > MAX) {
        return NextResponse.json({ error: "photo vide ou trop lourde" }, { status: 400 });
      }
      // L'appareil photo donne l'objet réel ; un collage vient d'une page marchande.
      const origin = body?.origine === "illustration" ? "illustration" : "photo";
      await storePhoto(code, buf, "jpg", { origin, credit });
    }
  } catch (e) {
    if (e instanceof PhotoError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }

  return NextResponse.json({ ok: true });
}
