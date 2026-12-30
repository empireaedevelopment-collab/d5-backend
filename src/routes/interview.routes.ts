import { Router } from "express";
import {
  listEmployerInterviews,
  scheduleInterview,
  rescheduleInterview,
  completeInterview,
  cancelInterview,
  sendInterviewReminder,
} from "../controllers/interview.controller";
import { authenticate } from "../middleware/auth.middleware";
import { authorize } from "../middleware/role.middleware";
import { csrfProtection } from "../middleware/csrf.middleware";

const router = Router();

router.use(authenticate);
router.use(authorize("EMPLOYER"));
router.use(csrfProtection);

router.get("/", listEmployerInterviews);
router.post("/", scheduleInterview);
router.patch("/:id", rescheduleInterview);
router.patch("/:id/complete", completeInterview);
router.patch("/:id/cancel", cancelInterview);
router.post("/:id/remind", sendInterviewReminder);

export default router;

