import type { Request, Response, NextFunction } from "express";
import { referralService } from "../services/referral.service";
import { sendSuccess } from "../utils/apiResponse";
import { getAuthUser, getParamId } from "../utils/requestHelpers";

export const getMyReferrals = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const data = await referralService.getMyDashboard(user.id);
    sendSuccess(res, "Referral dashboard retrieved", data);
  } catch (error) {
    next(error);
  }
};

export const redeemReferralReward = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const rewardId = getParamId(req, "id", "Reward ID");
    const idempotencyKey =
      typeof req.body?.idempotencyKey === "string"
        ? req.body.idempotencyKey
        : undefined;
    const data = await referralService.redeemReward(
      user.id,
      rewardId,
      idempotencyKey
    );
    sendSuccess(res, "Referral reward redeemed", data);
  } catch (error) {
    next(error);
  }
};

export const adminGetReferralOverview = async (
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const data = await referralService.adminGetOverview();
    sendSuccess(res, "Admin referral overview retrieved", data);
  } catch (error) {
    next(error);
  }
};

export const adminUpdateReferralRules = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const admin = getAuthUser(req);
    const data = await referralService.adminUpdateRules(admin.id, req.body);
    sendSuccess(res, "Referral rules updated", data);
  } catch (error) {
    next(error);
  }
};

export const adminApproveReferralReward = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const admin = getAuthUser(req);
    const rewardId = getParamId(req, "id", "Reward ID");
    const data = await referralService.adminApproveReward(admin.id, rewardId);
    sendSuccess(res, "Referral reward approved", data);
  } catch (error) {
    next(error);
  }
};

export const adminRejectReferralReward = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const admin = getAuthUser(req);
    const rewardId = getParamId(req, "id", "Reward ID");
    const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
    const data = await referralService.adminRejectReward(
      admin.id,
      rewardId,
      reason
    );
    sendSuccess(res, "Referral reward rejected", data);
  } catch (error) {
    next(error);
  }
};

export const adminReverseReferral = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const admin = getAuthUser(req);
    const referralId = getParamId(req, "id", "Referral ID");
    const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
    const data = await referralService.adminReverseReferral(
      admin.id,
      referralId,
      reason
    );
    sendSuccess(res, "Referral reversed", data);
  } catch (error) {
    next(error);
  }
};

