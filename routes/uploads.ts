import { Router } from "express";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import { requireAdmin } from "../middleware/auth";
import { getEnv } from "../config/env";
import { sniffImageMime } from "../utils/imageSniff";

const router = Router();

const MAX_FILES = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const CLOUDINARY_FOLDER = "allpastels/products";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES },
});

function isCloudinaryConfigured() {
  const env = getEnv();
  return Boolean(
    env.CLOUDINARY_CLOUD_NAME &&
      env.CLOUDINARY_API_KEY &&
      env.CLOUDINARY_API_SECRET
  );
}

function uploadToCloudinary(file: Express.Multer.File): Promise<string> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: CLOUDINARY_FOLDER,
        resource_type: "image",
        allowed_formats: ["jpg", "jpeg", "png", "webp", "avif", "gif"],
        use_filename: false,
        unique_filename: true,
      },
      (error, result) => {
        if (error) {
          return reject(error);
        }
        if (!result || !result.secure_url) {
          return reject(new Error("Cloudinary upload returned no URL"));
        }
        resolve(result.secure_url);
      }
    );
    stream.end(file.buffer);
  });
}

router.post(
  "/",
  requireAdmin,
  upload.array("images", MAX_FILES),
  async (req: Request, res: Response) => {
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Image storage is not configured. CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are required.",
      });
    }

    const files = (req.files as Express.Multer.File[] | undefined) ?? [];

    const invalid = files.filter(
      (file) => !ALLOWED_MIME_TYPES.has(file.mimetype)
    );
    if (invalid.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Unsupported image format: ${invalid.map((f) => f.mimetype).join(", ")}. Allowed: JPEG, PNG, WebP, AVIF, GIF.`,
      });
    }

    const mismatched = files.filter((file) => {
      const detected = sniffImageMime(file.buffer);
      return detected === null || detected !== file.mimetype;
    });
    if (mismatched.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Unsupported image format: ${mismatched.map((f) => f.mimetype).join(", ")}. Allowed: JPEG, PNG, WebP, AVIF, GIF.`,
      });
    }

    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No images were sent. Attach files under the 'images' field.",
      });
    }

    const env = getEnv();
    cloudinary.config({
      cloud_name: env.CLOUDINARY_CLOUD_NAME,
      api_key: env.CLOUDINARY_API_KEY,
      api_secret: env.CLOUDINARY_API_SECRET,
    });

    try {
      const urls = await Promise.all(files.map(uploadToCloudinary));
      return res.json({ success: true, data: { urls } });
    } catch (err) {
      const info =
        err instanceof Error
          ? { message: err.message, httpCode: (err as { http_code?: unknown }).http_code }
          : typeof err === "object" && err !== null
            ? {
                message:
                  typeof (err as { message?: unknown }).message === "string"
                    ? (err as { message: string }).message
                    : String(err),
                httpCode: (err as { http_code?: unknown }).http_code,
              }
            : { message: String(err), httpCode: undefined };

      if (info.httpCode === undefined || info.httpCode === null) {
        console.error("[uploads] Cloudinary upload failed:", info.message);
      } else {
        console.error("[uploads] Cloudinary upload failed:", info.message, info.httpCode);
      }

      return res.status(502).json({
        success: false,
        message: "Image upload failed. Please try again.",
      });
    }
  }
);

router.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Each image must be 5 MB or smaller."
        : err.code === "LIMIT_FILE_COUNT"
          ? `Send at most ${MAX_FILES} images at a time.`
          : err.code === "LIMIT_UNEXPECTED_FILE"
            ? "Unexpected file field. Use the 'images' form field."
            : "Image upload failed.";
    return res.status(400).json({ success: false, message });
  }
  return next(err);
});

export = router;
