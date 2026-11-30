import { NextResponse } from "next/server"
import { authorize, MAX_SLIP_BYTES, slipImage, SplitError, submitSlip } from "@/features/group/split"

const token = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || null

function fail(error: unknown) {
  if (error instanceof SplitError) return NextResponse.json({ error: error.code }, { status: error.status })
  console.error("[split/slip] failed", error)
  return NextResponse.json({ error: "FAILED" }, { status: 500 })
}

/** The debtor sends their transfer slip (multipart field "image"). Auth: the viewer's LIFF access token. */
export async function POST(req: Request, { params }: { params: Promise<{ billId: string }> }) {
  try {
    const { billId } = await params
    const { me } = await authorize(token(req), billId)
    const form = await req.formData().catch(() => null)
    const file = form?.get("image")
    if (!(file instanceof Blob) || file.size > MAX_SLIP_BYTES) throw new SplitError("INVALID", 400)
    return NextResponse.json(await submitSlip(billId, me, Buffer.from(await file.arrayBuffer()), file.type))
  } catch (error) {
    return fail(error)
  }
}

/** A debt's slip image (?debt=<id>), for its debtor or creditor. Never cached: it's private. */
export async function GET(req: Request, { params }: { params: Promise<{ billId: string }> }) {
  try {
    const { billId } = await params
    const { me } = await authorize(token(req), billId)
    const debtId = new URL(req.url).searchParams.get("debt")
    if (!debtId) throw new SplitError("INVALID", 400)
    const image = await slipImage(billId, me, debtId)
    return new Response(image.body, { headers: { "Content-Type": image.contentType, "Cache-Control": "private, no-store" } })
  } catch (error) {
    return fail(error)
  }
}
