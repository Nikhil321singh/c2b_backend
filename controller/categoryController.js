import categoryModel from "../models/categoryModel.js";
import s3Controller from "./s3.controller.js";
import { safeLog } from '../utils/piiMasking.js';

const CATEGORY_ICON_REQUIRED = 'Category icon is required';
const CATEGORY_ALREADY_EXISTS = 'Category already exists';

const getCategory = async (req, res) => {
  try {
    const data = await categoryModel.find().sort({ viewOn: 1 });
    res.status(200).json({ data, message: "categories fetched successfully." });
  } catch (error) {
    safeLog.error('Error fetching categories:', error);
    res.status(500).json({ message: error.message });
  }
};

const nextViewOn = async () => {
  const last = await categoryModel.findOne().sort({ viewOn: -1 }).select('viewOn');
  return last ? last.viewOn + 1 : 1;
};

const nextCategoryCode = async () => {
  const categories = await categoryModel.find().select('categoryCode');
  const numbers = categories
    .map(({ categoryCode }) => {
      const match = /^CTG(\d+)$/.exec(categoryCode || '');
      return match ? Number(match[1]) : 0;
    })
    .filter((value) => value > 0);
  return `CTG${numbers.length ? Math.max(...numbers) + 1 : 1}`;
};

const addCategory = async (req, res) => {
  try {
    const { categoryName } = req.body;
    const iconFile = req.files?.categoryIcon?.[0];

    if (!iconFile) {
      return res.status(400).json({ success: false, message: CATEGORY_ICON_REQUIRED, errors: { categoryIcon: CATEGORY_ICON_REQUIRED } });
    }

    const existing = await categoryModel.findOne({ categoryName: { $regex: `^${categoryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
    if (existing) {
      return res.status(409).json({ success: false, message: CATEGORY_ALREADY_EXISTS, errors: { categoryName: CATEGORY_ALREADY_EXISTS } });
    }

    const icon = await s3Controller.uploadFileBuffer(iconFile);
    const category = await categoryModel.create({
      categoryName,
      categoryCode: await nextCategoryCode(),
      viewOn: await nextViewOn(),
      icon,
    });

    return res.status(201).json({ success: true, message: 'Category created successfully', data: category });
  } catch (error) {
    safeLog.error('addCategory error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

const updateCategory = async (req, res) => {
  try {
    const { categoryCode, categoryName } = req.body;
    const iconFile = req.files?.categoryIcon?.[0];

    const category = await categoryModel.findOne({ categoryCode });
    if (!category) {
      return res.status(404).json({ success: false, message: 'Category not found' });
    }

    const escapedName = categoryName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const duplicate = await categoryModel.findOne({
      categoryCode: { $ne: categoryCode },
      categoryName: { $regex: `^${escapedName}$`, $options: 'i' },
    });
    if (duplicate) {
      return res.status(409).json({ success: false, message: CATEGORY_ALREADY_EXISTS, errors: { categoryName: CATEGORY_ALREADY_EXISTS } });
    }

    const update = { categoryName };
    if (iconFile) {
      update.icon = await s3Controller.uploadFileBuffer(iconFile);
    }

    const updated = await categoryModel.findOneAndUpdate({ categoryCode }, { $set: update }, { new: true });
    return res.status(200).json({ success: true, message: 'Category updated successfully', data: updated });
  } catch (error) {
    safeLog.error('updateCategory error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export default {
  getCategory,
  addCategory,
  updateCategory,
};
