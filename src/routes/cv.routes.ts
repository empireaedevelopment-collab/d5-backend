import { Router } from "express";
import {
  deleteCv,
  duplicateCv,
  exportCvDocx,
  exportCvPdf,
  generateAiCvContent,
  getCvDetails,
  importProfileCv,
  listMyCvs,
  runAtsCheck,
  saveCvToResumes,
  updateCv,
} from "../controllers/cv.controller";
import { authenticate } from "../middleware/auth.middleware";
import { authorize } from "../middleware/role.middleware";
import { csrfProtection } from "../middleware/csrf.middleware";

const router = Router();

router.use(authenticate);
router.use(authorize("JOB_SEEKER"));
router.use(csrfProtection);

router.get("/", listMyCvs);
router.post("/import-profile", importProfileCv);
router.get("/:id", getCvDetails);
router.patch("/:id", updateCv);
router.post("/:id/duplicate", duplicateCv);
router.delete("/:id", deleteCv);
router.post("/:id/ai-generate", generateAiCvContent);
router.post("/:id/ats-check", runAtsCheck);
router.get("/:id/export/pdf", exportCvPdf);
router.get("/:id/export/docx", exportCvDocx);
router.post("/:id/save-to-resumes", saveCvToResumes);

export default router;
