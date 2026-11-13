const express = require("express");
const multer = require("multer");
const { v2: cloudinary } = require("cloudinary");
const { requireAdmin } = require("../middleware/auth");

const router = express.Router();

const MAX_FILES = 10;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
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
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
}

function uploadToCloudinary(file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder: CLOUDINARY_FOLDER, resource_type: "image" },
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
  async (req, res) => {
    if (!isCloudinaryConfigured()) {
      return res.status(503).json({
        success: false,
        message:
          "Image storage is not configured. CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are required.",
      });
    }

    const files = req.files || [];
    const invalid = files.filter(
      (file) => !ALLOWED_MIME_TYPES.has(file.mimetype)
    );
    if (invalid.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Unsupported image format: ${invalid.map((f) => f.mimetype || f.originalname).join(", ")}. Allowed: JPEG, PNG, WebP, AVIF, GIF.`,
      });
    }
    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No images were sent. Attach files under the 'images' field.",
      });
    }

    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });

    try {
      const urls = await Promise.all(files.map(uploadToCloudinary));
      return res.json({ success: true, data: { urls } });
    } catch (err) {
      console.error("Upload to Cloudinary failed:", err);
      return res.status(502).json({
        success: false,
        message: "Image upload failed. Please try again.",
      });
    }
  }
);

router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Each image must be 10 MB or smaller."
        : err.code === "LIMIT_FILE_COUNT"
          ? `Send at most ${MAX_FILES} images at a time.`
          : err.code === "LIMIT_UNEXPECTED_FILE"
            ? "Unexpected file field. Use the 'images' form field."
            : "Image upload failed.";
    return res.status(400).json({ success: false, message });
  }
  return next(err);
});

module.exports = router;
