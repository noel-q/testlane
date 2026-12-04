/**
 * WI-119: the browser shrinks a picked photo before it uploads: centre-cropped to a square,
 * drawn on white (a transparent PNG would otherwise turn black), saved as a JPEG. The
 * re-encode drops EXIF, location included, so the server stores a small, metadata-free picture.
 */

/** Photos the page accepts before cropping (the server stores the JPEG it is sent). */
export const AVATAR_PICK_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
/** The largest file the page will try to decode. */
export const AVATAR_PICK_MAX_BYTES = 10 * 1024 * 1024
export const AVATAR_PICK_MESSAGE = 'Choose a PNG, JPEG or WebP image under 10 MB.'

/** Why a picked file is refused before anything is decoded or sent, or null. */
export function avatarPickRefusal(file: { type: string; size: number }): string | null {
  if (!(AVATAR_PICK_TYPES as readonly string[]).includes(file.type)) return AVATAR_PICK_MESSAGE
  if (file.size > AVATAR_PICK_MAX_BYTES) return AVATAR_PICK_MESSAGE
  return null
}

/** The largest centred square of a `width` × `height` image: its source rectangle. */
export function centreSquare(width: number, height: number): { sx: number; sy: number; side: number } {
  const side = Math.min(width, height)
  return { sx: Math.floor((width - side) / 2), sy: Math.floor((height - side) / 2), side }
}

/** Decodes `file`, centre-crops it to `size` × `size` on white and returns a JPEG (quality 0.9). Throws when it won't decode. */
export async function cropToSquareJpeg(file: Blob, size = 256): Promise<Blob> {
  const bitmap = await createImageBitmap(file)
  try {
    const { sx, sy, side } = centreSquare(bitmap.width, bitmap.height)
    if (side < 1) throw new Error('empty image')
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('no canvas')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, size, size)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size)
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('encode failed'))), 'image/jpeg', 0.9),
    )
  } finally {
    bitmap.close()
  }
}
