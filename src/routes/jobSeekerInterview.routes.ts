import { Router } from "express";
import {
  listJobSeekerInterviews,
  respondToInterview,
} from "../controllers/interview.controller";
import { authenticate } from "../middleware/auth.middleware";
import { authorize } from "../middleware/role.middleware";
import { csrfProtection } from "../middleware/csrf.middleware";

const router = Router();

router.use(authenticate);
router.use(authorize("JOB_SEEKER"));
router.use(csrfProtection);

router.get("/", listJobSeekerInterviews);
router.patch("/:id/respond", respondToInterview);

export default router;
