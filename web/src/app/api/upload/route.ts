import { checkUpload, decodeImage, readUploadForm } from "@/lib/upload-guard";
import { NextRequest } from "next/server";
import { uploadToCloudinary } from "@/lib/cloudinary";
import { corsEmptyResponse, corsResponse } from "@/lib/cors";

export const runtime = "nodejs";

export async function OPTIONS() {
  return corsEmptyResponse();
}

export async function POST(request: NextRequest) {
  const denied = await checkUpload(request, "upload");
  if (denied) return denied;
  try {
    const formData = await readUploadForm(request);
    if (!(formData instanceof FormData)) return formData;
    const file = formData.get("image") || formData.get("file");

    if (!(file instanceof File)) {
      return corsResponse(
        { message: "Image file is required." },
        { status: 400 },
      );
    }

    const buffer = await decodeImage(file, 5 * 1024 * 1024);
    if (!buffer) return corsResponse({ message: "Invalid or oversized image." }, { status: 400 });
    const uploaded = await uploadToCloudinary(buffer);

    return corsResponse({ imageUrl: uploaded.secureUrl });
  } catch (error) {
    return corsResponse(
      { message: "Failed to upload image." },
      { status: 500 },
    );
  }
}
