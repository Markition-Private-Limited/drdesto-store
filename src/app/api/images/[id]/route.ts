import { NextResponse } from "next/server";
import { readImage } from "@/lib/imagesStore";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const image = await readImage(id);
  if (!image) {
    return NextResponse.json({ error: "Image not found." }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(image.buffer), {
    status: 200,
    headers: {
      "Content-Type": image.contentType,
      // Images are immutable once uploaded (new uploads get a new id), so
      // they can be cached aggressively by browsers and CDNs.
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
