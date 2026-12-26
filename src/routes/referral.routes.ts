import { Router } from "express";
import {
  getMyReferrals,
  redeemReferralReward,
  adminGetReferralOverview,
  adminUpdateReferralRules,
  adminApproveReferralReward,
  adminRejectReferralReward,
  adminReverseReferral,
} from "../controllers/referral.controller";
import { authenticate } from "../middleware/auth.middleware";
import { authorize } from "../middleware/role.middleware";
import { csrfProtection } from "../middleware/csrf.middleware";

const router = Router();

router.use(authenticate);
router.use(csrfProtection);

// Member endpoints (Job Seeker & Employer)
router.get("/me", authorize("JOB_SEEKER", "EMPLOYER"), getMyReferrals);
router.post(
  "/rewards/:id/redeem",
  authorize("JOB_SEEKER", "EMPLOYER"),
  redeemReferralReward
);

// Admin endpoints
router.get("/admin/overview", authorize("ADMIN"), adminGetReferralOverview);
router.put("/admin/rules", authorize("ADMIN"), adminUpdateReferralRules);
router.post(
  "/admin/rewards/:id/approve",
  authorize("ADMIN"),
  adminApproveReferralReward
);
router.post(
  "/admin/rewards/:id/reject",
  authorize("ADMIN"),
  adminRejectReferralReward
);
router.post(
  "/admin/referrals/:id/reverse",
  authorize("ADMIN"),
  adminReverseReferral
);

export default router;

