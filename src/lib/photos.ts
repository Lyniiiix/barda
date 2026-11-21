import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp, { type Metadata } from "sharp";
import { db, photoDir } from "./db";
import { setPhoto, type PhotoMeta } from "./mutations";

/**
 * Images récupérées par leur adresse : depuis l'app (Adresse, Suggérer) comme
 * depuis le MCP. Le fichier est gardé avec l'objet, jamais un simple lien :
 * le matériel part souvent là où il n'y a pas de réseau.
 */

/** Côté le plus long d'une image gardée, le même que celui du navigateur. */
const MAX_SIDE = 1024;
/** Plafond du téléchargement, avant réduction. */
const MAX_DOWNLOAD = 12 * 1024 * 1024;
/** En dessous, c'est une icône ou un pixel de suivi, pas une image de l'objet. */
const MIN_SIDE = 100;
/** Garde-fou contre les images piégées qui explosent au décodage. */
const MAX_PIXELS = 50_000_000;
const FORMATS = new Set(["jpeg", "png", "webp", "gif"]);

/** Erreur à montrer telle quelle : à l'utilisateur dans l'app, au modèle dans le MCP. */
export class PhotoError extends Error {}

/**
 * Le serveur tourne au milieu d'un réseau privé : une adresse fournie par un
 * modèle ne doit pas lui faire lire une caméra ou une page d'administration.
 */
function isPrivate(ip: string): boolean {
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127) // CGNAT, dont Tailscale
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19));
  }
  const v6 = ip.toLowerCase();
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

async function assertPublic(url: URL) {
  if (!["http:", "https:"].includes(url.protocol)) throw new PhotoError("adresse http(s) attendue");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new PhotoError(`hôte introuvable : ${host}`);
    }
  }
  if (addresses.some(isPrivate)) throw new PhotoError("adresse d'un réseau privé, refusée");
}

async function readCapped(res: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_DOWNLOAD) throw new PhotoError("image trop lourde (plus de 12 Mo)");
    chunks.push(chunk);
  }
  if (size === 0) throw new PhotoError("image vide");
  return Buffer.concat(chunks);
}

/** Télécharge une image. Chaque redirection est revérifiée, pour ne pas finir sur le réseau privé. */
export async function fetchImage(raw: string): Promise<Buffer> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new PhotoError("adresse invalide"); }

  for (let hop = 0; hop <= 5; hop++) {
    await assertPublic(url);
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          "user-agent": "barda/1.0 (inventaire personnel)",
          // Sans préférence, certains CDN servent de l'AVIF.
          accept: "image/webp,image/jpeg,image/png;q=0.9,image/*;q=0.5",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new PhotoError(e instanceof Error && e.name === "TimeoutError"
        ? "la source met trop de temps à répondre"
        : "source injoignable");
    }

    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    if (!res.ok) throw new PhotoError(`la source a répondu ${res.status}`);

    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (type.startsWith("text/")) {
      await res.body?.cancel();
      throw new PhotoError(`cette adresse mène à une page (${type}), pas à une image : donner l'adresse de l'image elle-même`);
    }
    if (Number(res.headers.get("content-length") || 0) > MAX_DOWNLOAD) {
      await res.body?.cancel();
      throw new PhotoError("image trop lourde (plus de 12 Mo)");
    }
    return readCapped(res);
  }
  throw new PhotoError("trop de redirections");
}

export type Prepared = { buf: Buffer; ext: "jpg" | "webp"; width: number; height: number };

/**
 * Vérifie que c'est bien une image, la redresse, la réduit à 1024 px et la
 * réencode : JPEG, ou WebP si elle a de la transparence (un produit détouré).
 * Le réencodage retire au passage les métadonnées, position GPS comprise.
 */
export async function prepareImage(input: Buffer): Promise<Prepared> {
  let meta: Metadata;
  try {
    meta = await sharp(input, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    throw new PhotoError("ce n'est pas une image lisible");
  }
  if (!meta.format || !FORMATS.has(meta.format)) {
    throw new PhotoError(`format non pris en charge (${meta.format ?? "inconnu"}) : jpeg, png ou webp attendu`);
  }
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (Math.max(w, h) < MIN_SIDE) throw new PhotoError(`image trop petite (${w} × ${h} px)`);

  const base = sharp(input, { limitInputPixels: MAX_PIXELS })
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true });
  const alpha = !!meta.hasAlpha;
  try {
    const { data, info } = await (alpha ? base.webp({ quality: 82 }) : base.jpeg({ quality: 82, mozjpeg: true }))
      .toBuffer({ resolveWithObject: true });
    return { buf: data, ext: alpha ? "webp" : "jpg", width: info.width, height: info.height };
  } catch {
    throw new PhotoError("image illisible ou abîmée");
  }
}

/** Écrit le fichier à côté de la base et le rattache à l'objet. */
export async function storePhoto(code: string, buf: Buffer, ext: string, meta: PhotoMeta): Promise<string> {
  if (!db.prepare("SELECT 1 FROM items WHERE code = ?").get(code)) {
    throw new PhotoError(`Aucun objet avec le code ${code}.`);
  }
  // Le nom porte l'horodatage : chaque nouvelle image a sa propre adresse de cache.
  const name = `${code}-${Date.now().toString(36)}.${ext}`;
  await mkdir(photoDir(), { recursive: true });
  await writeFile(join(photoDir(), name), buf);
  setPhoto(code, name, meta);
  return name;
}
