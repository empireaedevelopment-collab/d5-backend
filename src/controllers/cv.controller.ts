import type { Request, Response, NextFunction } from "express";
import { cvService } from "../services/cv.service";
import { sendSuccess } from "../utils/apiResponse";
import { getAuthUser, getParamId } from "../utils/requestHelpers";

export const listMyCvs = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const result = await cvService.listMyCvs(user.id);
    sendSuccess(res, "CVs retrieved successfully", result);
  } catch (error) {
    next(error);
  }
};

export const importProfileCv = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const cv = await cvService.importProfileAndCreateDraft(user.id, req.body);
    sendSuccess(res, "CV draft created from profile successfully", cv, 201);
  } catch (error) {
    next(error);
  }
};

export const getCvDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const cv = await cvService.getCvById(user.id, id);
    sendSuccess(res, "CV retrieved successfully", cv);
  } catch (error) {
    next(error);
  }
};

export const updateCv = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const cv = await cvService.updateCv(user.id, id, req.body);
    sendSuccess(res, "CV updated successfully", cv);
  } catch (error) {
    next(error);
  }
};

export const duplicateCv = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const cv = await cvService.duplicateCv(user.id, id);
    sendSuccess(res, "CV duplicated successfully", cv, 201);
  } catch (error) {
    next(error);
  }
};

export const deleteCv = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    await cvService.deleteCv(user.id, id);
    sendSuccess(res, "CV deleted successfully", null);
  } catch (error) {
    next(error);
  }
};

export const generateAiCvContent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const cv = await cvService.generateAiContent(user.id, id, req.body);
    sendSuccess(res, "AI CV content generated successfully", cv);
  } catch (error) {
    next(error);
  }
};

export const runAtsCheck = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const report = await cvService.runAtsCheck(user.id, id);
    sendSuccess(res, "ATS compatibility check completed", report);
  } catch (error) {
    next(error);
  }
};

export const exportCvPdf = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const { buffer, fileName } = await cvService.exportPdf(user.id, id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", String(buffer.length));
    res.send(buffer);
  } catch (error) {
    next(error);
  }
};

export const exportCvDocx = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const { buffer, fileName } = await cvService.exportDocx(user.id, id);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Length", String(buffer.length));
    res.send(buffer);
  } catch (error) {
    next(error);
  }
};

export const saveCvToResumes = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = getAuthUser(req);
    const id = getParamId(req, "id", "CV ID");
    const resume = await cvService.saveToResumes(user.id, id, req.body);
    sendSuccess(res, "CV saved to your active resumes successfully", resume, 201);
  } catch (error) {
    next(error);
  }
};
