import sharp from "sharp";
import multer from "multer";
import path from "path";
import { Request, Response, NextFunction } from "express";

export class UploadValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadValidationError";
  }
}

const MAX_FILE_SIZE = 5 * 1024 * 1024;
const formats = new Map([
  [".jpg", "jpeg"], [".jpeg", "jpeg"], [".png", "png"], [".gif", "gif"], [".webp", "webp"],
]);
const storage = multer.memoryStorage();
const invalidImage = () => new UploadValidationError(
  "Invalid image. Choose a valid JPEG, PNG, GIF or WEBP photo with the matching extension.",
);

const fileFilter: multer.Options["fileFilter"] = (_req, file, cb) => {
  const format = formats.get(path.extname(file.originalname).toLowerCase());
  if (!format || file.mimetype !== "image/" + format) return cb(invalidImage());
  cb(null, true);
};

const getFilesFromRequest = (req: Request): Express.Multer.File[] => {
  if (req.file) {
    return [req.file];
  }

  if (Array.isArray(req.files)) {
    return req.files;
  }

  return [];
};

export const validateUploadedImages = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const files = getFilesFromRequest(req);

  if (files.length === 0) {
    return next();
  }

  try {
    // Decode sequentially to bound memory. Re-encoding removes EXIF locations.
    for (const file of files) {
      const image = sharp(file.buffer, { limitInputPixels: 40_000_000, failOn: "warning" });
      const { format } = await image.metadata();
      if (!format || formats.get(path.extname(file.originalname).toLowerCase()) !== format ||
          file.mimetype !== "image/" + format) return next(invalidImage());
      file.buffer = await image.rotate().resize(4096, 4096, {
        fit: "inside", withoutEnlargement: true,
      }).toBuffer();
      file.size = file.buffer.length;
      if (file.size > MAX_FILE_SIZE) return next(new UploadValidationError("Processed image exceeds 5MB."));
    }
  } catch {
    return next(invalidImage());
  }

  next();
};

export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 5,
    fields: 8,
    fieldSize: 4096,
    parts: 14,
  },
});
