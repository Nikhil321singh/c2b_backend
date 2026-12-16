import express from "express";
import multer from "multer";
import brandsController from "../controller/brandsController.js";
import verifyToken from "../middlewares/authJwt.js";
import { checkRole, ROLES } from "../middlewares/rbac.js";
import {
  adminModelsQuerySchema,
  brandCreateSchema,
  brandUpdateSchema,
  idParamSchema,
  imageFileFilter,
  IMAGE_UPLOAD_LIMITS,
  validateBody,
  validateImages,
  validateModelBody,
  validateParams,
  validateQuery,
} from "../utils/modelManagementValidator.js";

const brandsRoute = express.Router();
const superAdmin = [verifyToken, checkRole([ROLES.SUPER_ADMIN])];
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: imageFileFilter,
  limits: IMAGE_UPLOAD_LIMITS,
});

const updateModelHandlers = () => [
  ...superAdmin,
  validateParams(idParamSchema),
  upload.fields(photoFields),
  validateImages({ max: 4 }),
  validateModelBody(),
  brandsController.updateModel,
]

const photoFields = [
  { name: "front" },
  { name: "back" },
  { name: "upFront" },
  { name: "downFront" },
]

brandsRoute
  .post(
    "/add-brand",
    ...superAdmin,
    upload.fields([{ name: "brandImage" }]),
    validateImages({ required: ["brandImage"], max: 1 }),
    validateBody(brandCreateSchema),
    brandsController.create,
  )
  .post(
    "/update",
    ...superAdmin,
    upload.fields([{ name: "brandImage" }]),
    validateImages({ max: 1 }),
    validateBody(brandUpdateSchema),
    brandsController.updateBrand,
  )
  .post(
    "/add-model",
    ...superAdmin,
    upload.fields(photoFields),
    validateImages({ required: ["front"], max: 4 }),
    validateModelBody(),
    brandsController.createModel,
  )
  .put("/model/:id", ...updateModelHandlers())
  // API Gateway lets the browser use GET and POST only, so the app calls this.
  .post("/model/:id", ...updateModelHandlers())
  .get(
    "/admin/models",
    ...superAdmin,
    validateQuery(adminModelsQuerySchema),
    brandsController.getAdminModels,
  )
  .get("/getBrands", verifyToken, brandsController.getBrands)
  .get("/getAllBrandsModels", verifyToken, brandsController.getAllBrandsModels)
  .post("/getSelectedBrandModels", verifyToken, brandsController.SelectedBrandModels)

brandsRoute.use((error, req, res, next) => {
  if (
    error instanceof multer.MulterError ||
    error.message?.includes('Only jpg') ||
    error.message?.includes('exceeds')
  ) {
    return res.status(400).json({ success: false, message: error.message });
  }
  return next(error);
});

export default brandsRoute;
