import { CategoryIcon } from "./icons";

/**
 * La photo si elle existe, sinon l'icône de la catégorie. Jamais un trou.
 * Une illustration (image trouvée, pas l'objet lui-même) porte un badge discret.
 */
export default function ItemAvatar({
  code, photo, category, origin = "", size = 46,
}: { code: string; photo: string; category: string; origin?: string; size?: number }) {
  if (photo) {
    const img = (
      <img
        className="avatar"
        // Le nom du fichier change à chaque nouvelle image : le cache ne ressert pas l'ancienne.
        src={`/api/photo/${code}?v=${encodeURIComponent(photo)}`}
        alt=""
        width={size}
        height={size}
        style={{ width: size, height: size }}
      />
    );
    if (origin !== "illustration") return img;
    return (
      <span className="avatar-wrap" title="Illustration : une image trouvée, pas la photo de cet objet">
        {img}
        <span className="avatar-badge">{size >= 60 ? "illustration" : "illus."}</span>
      </span>
    );
  }
  return (
    <span className="avatar icon" style={{ width: size, height: size }}>
      <CategoryIcon category={category} size={Math.round(size * 0.46)} />
    </span>
  );
}
