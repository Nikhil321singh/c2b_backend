import express from "express";
import multer from "multer";
import categoryController from "../controller/categoryController.js";
import verifyToken from "../middlewares/authJwt.js";
import { checkRole, ROLES } from "../middlewares/rbac.js";
import {
  categoryCreateSchema,
  categoryUpdateSchema,
  validateBody,
  validateImages,
  imageFileFilter,
  IMAGE_UPLOAD_LIMITS,
} from "../utils/modelManagementValidator.js";

const categoryRoute = express.Router();
const superAdmin = [verifyToken, checkRole([ROLES.SUPER_ADMIN])];
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: imageFileFilter,
  limits: IMAGE_UPLOAD_LIMITS,
});

categoryRoute
  .get("/getAll", verifyToken, categoryController.getCategory)
  .post(
    "/add",
    ...superAdmin,
    upload.fields([{ name: "categoryIcon" }]),
    validateImages({ required: ["categoryIcon"], max: 1 }),
    validateBody(categoryCreateSchema),
    categoryController.addCategory,
  )
  .post(
    "/update",
    ...superAdmin,
    upload.fields([{ name: "categoryIcon" }]),
    validateImages({ max: 1 }),
    validateBody(categoryUpdateSchema),
    categoryController.updateCategory,
  );

categoryRoute.use((error, req, res, next) => {
  if (error instanceof multer.MulterError || error.message?.includes('Only jpg')) {
    return res.status(400).json({ success: false, message: error.message });
  }
  return next(error);
});

export default categoryRoute;
