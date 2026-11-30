/**
 * Repayment slip images for group bills, in a private Supabase Storage bucket. Server only: the
 * service role key never reaches the browser, and images are served through /api/split/[billId]/slip
 * to the debtor and creditor of that debt only.
 *
 * Setup: create a private bucket named `group-slips` in the Supabase project (Storage → New bucket,
 * "Public" off) and set SUPABASE_SERVICE_ROLE_KEY (Project settings → API). NEXT_PUBLIC_SUPABASE_URL
 * is already set. Without them slips are still checked with the bank, just not kept as images.
 */

export const SLIP_BUCKET = "group-slips"

function config() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, "")
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  return url && key ? { url, key } : null
}

const objectUrl = (base: string, path: string) => `${base}/storage/v1/object/${SLIP_BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`

/** Stores the image and returns its path, or null when storage isn't set up or the upload fails. */
export async function saveSlipImage(path: string, image: Buffer, contentType = "image/jpeg"): Promise<string | null> {
  const c = config()
  if (!c) return null
  try {
    const res = await fetch(objectUrl(c.url, path), {
      method: "POST",
      headers: { Authorization: `Bearer ${c.key}`, apikey: c.key, "Content-Type": contentType, "x-upsert": "true" },
      body: new Uint8Array(image),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      console.error("[slip-storage] upload failed", res.status, await res.text().catch(() => ""))
      return null
    }
    return path
  } catch (error) {
    console.error("[slip-storage] upload failed", error)
    return null
  }
}

/** The stored image, or null when it's gone or storage isn't set up. */
export async function readSlipImage(path: string): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const c = config()
  if (!c) return null
  try {
    const res = await fetch(objectUrl(c.url, path), { headers: { Authorization: `Bearer ${c.key}`, apikey: c.key }, cache: "no-store", signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return null
    return { body: await res.arrayBuffer(), contentType: res.headers.get("content-type") ?? "image/jpeg" }
  } catch {
    return null
  }
}

/** Removes images (best effort: a leftover private image does no harm). */
export async function deleteSlipImages(paths: string[]) {
  const c = config()
  if (!c || paths.length === 0) return
  try {
    await fetch(`${c.url}/storage/v1/object/${SLIP_BUCKET}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${c.key}`, apikey: c.key, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: paths }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    console.warn("[slip-storage] delete failed", error)
  }
}
