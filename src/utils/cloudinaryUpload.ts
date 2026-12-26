import sharp from "sharp";
import type { UploadApiResponse } from "cloudinary";
import cloudinary from "../config/cloudinary";
import { AppError } from "./AppError";

export async function optimizeAndUploadImage(options: {
  buffer: Buffer;
  publicId: string;
  width: number;
  height: number;
}): Promise<string> {
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new AppError("Image storage is not configured", 503);
  }

  let optimizedBuffer: Buffer;
  try {
    const image = sharp(options.buffer, {
      limitInputPixels: 25000000,
      failOn: "error",
    });
    const metadata = await image.metadata();
    if (
      !metadata.format ||
      !["jpeg", "png", "webp"].includes(metadata.format)
    ) {
      throw new AppError("Invalid image format", 400);
    }

    optimizedBuffer = await image
      .rotate()
      .resize(options.width, options.height, {
        fit: "cover",
        position: "centre",
        withoutEnlargement: true,
      })
      .webp({ quality: 85 })
      .toBuffer();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("Invalid or corrupted image file", 400);
  }

  const result = await new Promise<UploadApiResponse>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: "image",
        public_id: options.publicId,
        overwrite: true,
        invalidate: true,
        format: "webp",
        timeout: 60000,
      },
      (error, res) => {
        if (error || !res) {
          return reject(
            new AppError("Unable to upload image to storage", 502)
          );
        }
        resolve(res);
      }
    );

    stream.on("error", () => {
      reject(new AppError("Unable to upload image to storage", 502));
    });

    stream.end(optimizedBuffer);
  });

  return result.secure_url;
}

export const NEWS_VIDEO_MAX_SIZE_BYTES =
  Number(process.env.NEWS_VIDEO_MAX_SIZE_BYTES) || 30 * 1024 * 1024;
export const NEWS_VIDEO_MAX_DURATION_SECONDS =
  Number(process.env.NEWS_VIDEO_MAX_DURATION_SECONDS) || 120;
export const NEWS_IMAGE_MAX_SIZE_BYTES =
  Number(process.env.NEWS_IMAGE_MAX_SIZE_BYTES) || 5 * 1024 * 1024;
export const NEWS_CAROUSEL_MAX_IMAGES =
  Number(process.env.NEWS_CAROUSEL_MAX_IMAGES) || 10;

export async function uploadNewsVideo(options: {
  buffer: Buffer;
  publicId: string;
}): Promise<{
  videoUrl: string;
  thumbnailUrl: string;
  durationSeconds: number | null;
}> {
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw new AppError("Video storage is not configured", 503);
  }

  if (options.buffer.length > NEWS_VIDEO_MAX_SIZE_BYTES) {
    const maxMb = Math.round(NEWS_VIDEO_MAX_SIZE_BYTES / (1024 * 1024));
    throw new AppError(`News video must not exceed ${maxMb} MB`, 400);
  }

  const result = await new Promise<UploadApiResponse>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: "video",
        public_id: options.publicId,
        overwrite: true,
        invalidate: true,
        timeout: 120000,
      },
      (error, res) => {
        if (error || !res) {
          return reject(
            new AppError("Unable to upload video to storage", 502)
          );
        }
        resolve(res);
      }
    );

    stream.on("error", () => {
      reject(new AppError("Unable to upload video to storage", 502));
    });

    stream.end(options.buffer);
  });

  const durationSeconds =
    typeof result.duration === "number" ? Math.round(result.duration) : null;

  if (
    durationSeconds !== null &&
    durationSeconds > NEWS_VIDEO_MAX_DURATION_SECONDS
  ) {
    await cloudinary.uploader
      .destroy(result.public_id, { resource_type: "video" })
      .catch(() => undefined);
    throw new AppError(
      `News video duration must not exceed ${NEWS_VIDEO_MAX_DURATION_SECONDS} seconds`,
      400
    );
  }

  const thumbnailUrl = cloudinary.url(result.public_id, {
    resource_type: "video",
    format: "jpg",
    secure: true,
    transformation: [{ width: 1200, height: 675, crop: "fill" }],
  });

  return {
    videoUrl: result.secure_url,
    thumbnailUrl,
    durationSeconds,
  };
}

