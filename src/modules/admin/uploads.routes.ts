/** Image uploads to Cloudinary (categories, banners, products, customer profile photos). */
import { Router, type RequestHandler } from "express";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";
import { env } from "../../config/env.js";
import { requireAdminManager } from "../../middleware/auth.js";
import { sendSuccess } from "../../utils/api-response.js";
import { HttpError } from "../../utils/http-error.js";

export const adminUploadsRouter = Router();

const cmsImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_request, file, callback) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      callback(new HttpError(415, "UNSUPPORTED_IMAGE_TYPE", "Choose a JPEG, PNG, or WebP image."));
      return;
    }
    callback(null, true);
  },
});

export const receiveCmsImage: RequestHandler = (request, response, next) => {
  cmsImageUpload.single("image")(request, response, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      next(new HttpError(tooLarge ? 413 : 400, tooLarge ? "IMAGE_TOO_LARGE" : "INVALID_IMAGE_UPLOAD",
        tooLarge ? "Image files must be 5 MB or smaller." : "Choose one image file to upload."));
      return;
    }
    next(error);
  });
};

function configureCloudinary() {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new HttpError(503, "IMAGE_UPLOAD_NOT_CONFIGURED", "Configure Cloudinary in the backend environment to upload images.");
  }
  cloudinary.config({
    cloud_name: env.CLOUDINARY_CLOUD_NAME,
    api_key: env.CLOUDINARY_API_KEY,
    api_secret: env.CLOUDINARY_API_SECRET,
    secure: true,
  });
}

/** Removes an uploaded image; a failure is only logged by the caller, never shown to the shopper. */
export async function deleteCmsImage(publicId: string) {
  configureCloudinary();
  await cloudinary.uploader.destroy(publicId, { resource_type: "image", invalidate: true });
}

export async function uploadCmsImage(file: Express.Multer.File, folder: "banners" | "categories" | "products" | "avatars") {
  configureCloudinary();
  return new Promise<{ url: string; publicId: string }>((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: `kalpaman/${folder}`,
      resource_type: "image",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
      transformation: folder === "avatars"
        ? [{ width: 400, height: 400, crop: "fill", gravity: "face" }, { quality: "auto" }]
        : [{ width: 1600, height: 1600, crop: "limit" }],
    }, (error, result) => {
      if (error) {
        reject(error);
        return;
      }
      if (!result) {
        reject(new Error("Cloudinary returned no uploaded image."));
        return;
      }
      resolve({ url: result.secure_url, publicId: result.public_id });
    });
    stream.end(file.buffer);
  });
}

adminUploadsRouter.post("/admin/uploads/category-image", receiveCmsImage, async (request, response) => {
  const file = request.file;
  if (!file) throw new HttpError(400, "IMAGE_REQUIRED", "Choose an image file to upload.");
  const uploaded = await uploadCmsImage(file, "categories");
  sendSuccess(response, uploaded, { status: 201, message: "Category image uploaded successfully" });
});

adminUploadsRouter.post("/admin/uploads/banner-image", requireAdminManager, receiveCmsImage, async (request, response) => {
  const file = request.file;
  if (!file) throw new HttpError(400, "IMAGE_REQUIRED", "Choose an image file to upload.");
  const uploaded = await uploadCmsImage(file, "banners");
  sendSuccess(response, uploaded, { status: 201, message: "Banner image uploaded successfully" });
});

adminUploadsRouter.post("/admin/uploads/product-image", receiveCmsImage, async (request, response) => {
  const file = request.file;
  if (!file) throw new HttpError(400, "IMAGE_REQUIRED", "Choose an image file to upload.");
  const uploaded = await uploadCmsImage(file, "products");
  sendSuccess(response, uploaded, { status: 201, message: "Product image uploaded successfully" });
});
