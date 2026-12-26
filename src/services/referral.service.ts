import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../config/database";
import { env } from "../config/env";
import { AppError } from "../utils/AppError";
import { createNotification } from "./notification.service";
import { recordAuditLog } from "./audit.service";

export const REFERRAL_COMBINATIONS = [
  "JOB_SEEKER_TO_JOB_SEEKER",
  "JOB_SEEKER_TO_EMPLOYER",
  "EMPLOYER_TO_JOB_SEEKER",
  "EMPLOYER_TO_EMPLOYER",
] as const;

export type ReferralCombination = (typeof REFERRAL_COMBINATIONS)[number];

export const REWARD_TYPES = [
  "MEMBERSHIP_DISCOUNT",
  "PLATFORM_CREDITS",
  "EXTRA_JOB_APPLICATIONS",
  "EXTRA_JOB_POSTINGS",
  "MEMBERSHIP_EXTENSION",
] as const;

export type ReferralRewardType = (typeof REWARD_TYPES)[number];

const ruleUpdateItemSchema = z.object({
  combination: z.enum(REFERRAL_COMBINATIONS),
  isEnabled: z.boolean(),
  eligiblePlanCodes: z.array(z.string().trim().min(1)).nullable().optional(),
  rewardType: z.enum(REWARD_TYPES),
  rewardValue: z.coerce.number().min(0).max(100000),
  referredBonusType: z.enum(REWARD_TYPES).nullable().optional(),
  referredBonusValue: z.coerce.number().min(0).max(100000).optional(),
  approvalMode: z.enum(["AUTO", "MANUAL"]),
  rewardExpiryDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
  reverseOnRefund: z.boolean(),
});

const updateRulesPayloadSchema = z.object({
  isProgramActive: z.boolean(),
  rules: z.array(ruleUpdateItemSchema).min(1),
});

function buildCombination(
  referrerRole: string,
  referredRole: string
): ReferralCombination | null {
  if (referrerRole === "JOB_SEEKER" && referredRole === "JOB_SEEKER") {
    return "JOB_SEEKER_TO_JOB_SEEKER";
  }
  if (referrerRole === "JOB_SEEKER" && referredRole === "EMPLOYER") {
    return "JOB_SEEKER_TO_EMPLOYER";
  }
  if (referrerRole === "EMPLOYER" && referredRole === "JOB_SEEKER") {
    return "EMPLOYER_TO_JOB_SEEKER";
  }
  if (referrerRole === "EMPLOYER" && referredRole === "EMPLOYER") {
    return "EMPLOYER_TO_EMPLOYER";
  }
  return null;
}

function generateCandidateCode(): string {
  const token = randomBytes(3).toString("hex").toUpperCase();
  return `D5${token}`;
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 24 * 60 * 60 * 1000);
}

async function ensureDefaultRules(
  client: Prisma.TransactionClient | typeof prisma = prisma
) {
  for (const combination of REFERRAL_COMBINATIONS) {
    await client.referralRule.upsert({
      where: { combination },
      update: {},
      create: {
        combination,
        isProgramActive: false,
        isEnabled: false,
        rewardType: "PLATFORM_CREDITS",
        rewardValue: 0,
        approvalMode: "MANUAL",
        reverseOnRefund: true,
        cashbackEnabled: false,
      },
    });
  }
  return client.referralRule.findMany({
    orderBy: { combination: "asc" },
  });
}

async function tryCreateOrQualifyReward(
  tx: Prisma.TransactionClient,
  referralId: string
) {
  const referral = await tx.referral.findUnique({
    where: { id: referralId },
    include: {
      reward: true,
      referrerUser: { select: { id: true, status: true } },
    },
  });

  if (!referral || referral.reward) return null;
  if (referral.purchaseStatus !== "PAID") return null;
  if (
    referral.combination.endsWith("_TO_EMPLOYER") &&
    !referral.employerVerified
  ) {
    return null;
  }

  const rule = await tx.referralRule.findUnique({
    where: { combination: referral.combination },
  });
  if (!rule || !rule.isProgramActive || !rule.isEnabled) {
    return null;
  }

  const rewardVal = Number(rule.rewardValue);
  if (rewardVal <= 0) {
    return null;
  }

  const now = new Date();
  const isAuto = rule.approvalMode === "AUTO";
  const expiresAt = rule.rewardExpiryDays
    ? addDays(now, rule.rewardExpiryDays)
    : null;

  await tx.referral.update({
    where: { id: referral.id },
    data: {
      status: isAuto ? "REWARDED" : "ELIGIBLE",
      eligibleAt: now,
    },
  });

  const reward = await tx.referralReward.create({
    data: {
      referralId: referral.id,
      beneficiaryUserId: referral.referrerUserId,
      rewardType: rule.rewardType,
      rewardValue: rewardVal,
      remainingValue: rewardVal,
      status: isAuto ? "APPROVED" : "PENDING",
      approvedAt: isAuto ? now : null,
      expiresAt,
      idempotencyKey: `ref-reward:${referral.id}`,
    },
  });

  if (isAuto) {
    await tx.referralTransaction.create({
      data: {
        rewardId: reward.id,
        userId: referral.referrerUserId,
        type: "CREDIT",
        rewardType: reward.rewardType,
        amount: rewardVal,
        description: `Referral reward approved (${referral.combination.replaceAll("_", " ")})`,
        idempotencyKey: `ref-credit:${reward.id}`,
      },
    });

    await createNotification(tx, {
      userId: referral.referrerUserId,
      type: "SYSTEM",
      title: "Referral Reward Approved",
      message: `Your referral qualified and ${rewardVal} (${reward.rewardType.replaceAll("_", " ")}) has been credited.`,
      link: "/job-seeker/referrals",
      entityType: "ReferralReward",
      entityId: reward.id,
    });
  }

  return reward;
}

export const referralService = {
  async ensureUserReferralCode(
    tx: Prisma.TransactionClient | typeof prisma,
    userId: string
  ) {
    const existing = await tx.referralCode.findUnique({
      where: { userId },
    });
    if (existing) return existing;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = generateCandidateCode();
      try {
        return await tx.referralCode.create({
          data: { userId, code, isActive: true },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002"
        ) {
          continue;
        }
        throw err;
      }
    }
    throw new AppError("Unable to generate unique referral code", 500);
  },

  async recordReferralOnRegistration(
    tx: Prisma.TransactionClient,
    params: {
      referralCode?: string | null;
      referredUserId: string;
      referredRole: "JOB_SEEKER" | "EMPLOYER";
      referredEmail?: string | null;
      referredPhone?: string | null;
    }
  ) {
    const normalized = params.referralCode?.trim().toUpperCase();
    if (!normalized) return null;

    const codeRecord = await tx.referralCode.findUnique({
      where: { code: normalized },
      include: {
        user: {
          select: { id: true, role: true, status: true, email: true, verifiedPhone: true },
        },
      },
    });

    if (!codeRecord || !codeRecord.isActive || codeRecord.user.status !== "ACTIVE") {
      throw new AppError("Invalid or inactive referral code.", 400);
    }

    if (codeRecord.user.id === params.referredUserId) {
      throw new AppError("Self-referrals are not permitted.", 400);
    }

    if (
      params.referredEmail &&
      codeRecord.user.email &&
      params.referredEmail.toLowerCase() === codeRecord.user.email.toLowerCase()
    ) {
      throw new AppError("Self-referrals are not permitted.", 400);
    }

    const combination = buildCombination(codeRecord.user.role, params.referredRole);
    if (!combination) {
      throw new AppError("Referral combination is not supported.", 400);
    }

    const existingForUser = await tx.referral.findUnique({
      where: { referredUserId: params.referredUserId },
    });
    if (existingForUser) {
      throw new AppError("A referral is already recorded for this account.", 409);
    }

    return tx.referral.create({
      data: {
        referralCodeId: codeRecord.id,
        referrerUserId: codeRecord.user.id,
        referredUserId: params.referredUserId,
        combination,
        status: "REGISTERED",
        purchaseStatus: "NONE",
        employerVerified: false,
      },
    });
  },

  async handleQualifyingPurchase(
    tx: Prisma.TransactionClient,
    params: {
      userId: string;
      userRole: string;
      subscriptionId: string;
      paymentId: string;
      planCode: string;
      isTestPayment: boolean;
    }
  ) {
    const referral = await tx.referral.findUnique({
      where: { referredUserId: params.userId },
    });
    if (!referral) return null;
    if (referral.status === "REJECTED" || referral.status === "REVERSED") {
      return null;
    }

    if (params.isTestPayment) {
      if (referral.purchaseStatus === "NONE") {
        await tx.referral.update({
          where: { id: referral.id },
          data: { purchaseStatus: "TEST_ONLY" },
        });
      }
      return null;
    }

    const rule = await tx.referralRule.findUnique({
      where: { combination: referral.combination },
    });
    if (rule?.eligiblePlanCodes && Array.isArray(rule.eligiblePlanCodes)) {
      const allowed = rule.eligiblePlanCodes.map(String);
      if (allowed.length > 0 && !allowed.includes(params.planCode)) {
        return null;
      }
    }

    let employerVerified = referral.employerVerified;
    if (params.userRole === "EMPLOYER" && !employerVerified) {
      const profile = await tx.employerProfile.findUnique({
        where: { userId: params.userId },
        select: { verificationStatus: true },
      });
      employerVerified = profile?.verificationStatus === "VERIFIED";
    }

    await tx.referral.update({
      where: { id: referral.id },
      data: {
        purchaseStatus: "PAID",
        qualifyingSubscriptionId: params.subscriptionId,
        qualifyingPaymentId: params.paymentId,
        employerVerified,
      },
    });

    return tryCreateOrQualifyReward(tx, referral.id);
  },

  async handleEmployerVerified(
    tx: Prisma.TransactionClient,
    employerUserId: string
  ) {
    const referral = await tx.referral.findUnique({
      where: { referredUserId: employerUserId },
    });
    if (!referral) return null;
    if (referral.status === "REJECTED" || referral.status === "REVERSED") {
      return null;
    }

    await tx.referral.update({
      where: { id: referral.id },
      data: { employerVerified: true },
    });

    return tryCreateOrQualifyReward(tx, referral.id);
  },

  async getMyDashboard(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, status: true },
    });
    if (!user || user.status !== "ACTIVE") {
      throw new AppError("Active user account required", 403);
    }

    const codeRecord = await this.ensureUserReferralCode(prisma, userId);
    const rules = await ensureDefaultRules(prisma);
    const isProgramActive = rules.some((r) => r.isProgramActive);

    const [referrals, rewards, transactions] = await Promise.all([
      prisma.referral.findMany({
        where: { referrerUserId: userId },
        orderBy: { createdAt: "desc" },
        include: {
          referredUser: {
            select: {
              id: true,
              fullName: true,
              role: true,
              createdAt: true,
            },
          },
          reward: true,
        },
      }),
      prisma.referralReward.findMany({
        where: { beneficiaryUserId: userId },
        orderBy: { createdAt: "desc" },
      }),
      prisma.referralTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 30,
      }),
    ]);

    const totalReferrals = referrals.length;
    const successfulReferrals = referrals.filter((r) =>
      ["ELIGIBLE", "REWARDED"].includes(r.status)
    ).length;
    const pendingReferrals = referrals.filter(
      (r) => r.status === "REGISTERED"
    ).length;
    const approvedRewardsCount = rewards.filter((rw) =>
      ["APPROVED", "REDEEMED"].includes(rw.status)
    ).length;
    const redeemableRewards = rewards.filter(
      (rw) => rw.status === "APPROVED" && Number(rw.remainingValue) > 0
    );

    const frontendBase = env.FRONTEND_URL.replace(/\/+$/, "");
    const referralLink = `${frontendBase}/register?ref=${codeRecord.code}`;

    return {
      isProgramActive,
      code: codeRecord.code,
      referralLink,
      stats: {
        totalReferrals,
        successfulReferrals,
        pendingReferrals,
        approvedRewardsCount,
        availableCredits: redeemableRewards.reduce(
          (sum, rw) => sum + Number(rw.remainingValue),
          0
        ),
      },
      referrals: referrals.map((r) => ({
        id: r.id,
        combination: r.combination,
        status: r.status,
        purchaseStatus: r.purchaseStatus,
        employerVerified: r.employerVerified,
        createdAt: r.createdAt.toISOString(),
        referredUser: {
          fullName: r.referredUser.fullName,
          role: r.referredUser.role,
        },
        reward: r.reward
          ? {
              id: r.reward.id,
              rewardType: r.reward.rewardType,
              rewardValue: Number(r.reward.rewardValue),
              remainingValue: Number(r.reward.remainingValue),
              status: r.reward.status,
              expiresAt: r.reward.expiresAt?.toISOString() ?? null,
            }
          : null,
      })),
      rewards: rewards.map((rw) => ({
        id: rw.id,
        rewardType: rw.rewardType,
        rewardValue: Number(rw.rewardValue),
        remainingValue: Number(rw.remainingValue),
        status: rw.status,
        approvedAt: rw.approvedAt?.toISOString() ?? null,
        redeemedAt: rw.redeemedAt?.toISOString() ?? null,
        expiresAt: rw.expiresAt?.toISOString() ?? null,
        createdAt: rw.createdAt.toISOString(),
      })),
      transactions: transactions.map((t) => ({
        id: t.id,
        type: t.type,
        rewardType: t.rewardType,
        amount: Number(t.amount),
        description: t.description,
        createdAt: t.createdAt.toISOString(),
      })),
    };
  },

  async redeemReward(userId: string, rewardId: string, idempotencyKey?: string) {
    const key = idempotencyKey?.trim() || `redeem:${userId}:${rewardId}`;

    return prisma.$transaction(async (tx) => {
      const existingTxn = await tx.referralTransaction.findUnique({
        where: { idempotencyKey: key },
      });
      if (existingTxn) {
        return { idempotentReplay: true, transaction: existingTxn };
      }

      const reward = await tx.referralReward.findFirst({
        where: { id: rewardId, beneficiaryUserId: userId },
      });
      if (!reward) {
        throw new AppError("Referral reward not found", 404);
      }
      if (reward.status !== "APPROVED") {
        throw new AppError(
          `Reward cannot be redeemed in status ${reward.status}`,
          400
        );
      }
      if (reward.expiresAt && reward.expiresAt.getTime() <= Date.now()) {
        await tx.referralReward.update({
          where: { id: reward.id },
          data: { status: "EXPIRED" },
        });
        throw new AppError("This referral reward has expired.", 400);
      }

      const value = Number(reward.remainingValue);
      if (value <= 0) {
        throw new AppError("Reward has already been redeemed.", 409);
      }

      // Apply membership extension directly if user has an active subscription
      if (reward.rewardType === "MEMBERSHIP_EXTENSION") {
        const activeSub = await tx.subscription.findFirst({
          where: {
            userId,
            status: "ACTIVE",
            revokedAt: null,
            endsAt: { gt: new Date() },
          },
          orderBy: { endsAt: "desc" },
        });
        if (!activeSub) {
          throw new AppError(
            "An active membership subscription is required to redeem a membership extension.",
            400
          );
        }
        await tx.subscription.update({
          where: { id: activeSub.id },
          data: { endsAt: addDays(activeSub.endsAt, Math.round(value)) },
        });
      }

      const updatedReward = await tx.referralReward.update({
        where: { id: reward.id },
        data: {
          status: "REDEEMED",
          remainingValue: 0,
          redeemedAt: new Date(),
        },
      });

      const txn = await tx.referralTransaction.create({
        data: {
          rewardId: reward.id,
          userId,
          type: "REDEEM",
          rewardType: reward.rewardType,
          amount: value,
          description: `Redeemed ${reward.rewardType.replaceAll("_", " ")} (${value})`,
          idempotencyKey: key,
        },
      });

      return {
        idempotentReplay: false,
        reward: {
          ...updatedReward,
          rewardValue: Number(updatedReward.rewardValue),
          remainingValue: Number(updatedReward.remainingValue),
        },
        transaction: {
          ...txn,
          amount: Number(txn.amount),
        },
      };
    });
  },

  async adminGetOverview() {
    const [rules, referrals, rewards, transactions] = await Promise.all([
      ensureDefaultRules(prisma),
      prisma.referral.findMany({
        orderBy: { createdAt: "desc" },
        include: {
          referralCode: { select: { code: true } },
          referrerUser: { select: { id: true, fullName: true, email: true, role: true } },
          referredUser: { select: { id: true, fullName: true, email: true, role: true } },
          reward: true,
        },
      }),
      prisma.referralReward.findMany({ orderBy: { createdAt: "desc" } }),
      prisma.referralTransaction.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          user: { select: { id: true, fullName: true, email: true } },
        },
      }),
    ]);

    return {
      isProgramActive: rules.some((r) => r.isProgramActive),
      stats: {
        totalReferrals: referrals.length,
        eligibleCount: referrals.filter((r) => r.status === "ELIGIBLE").length,
        rewardedCount: referrals.filter((r) => r.status === "REWARDED").length,
        pendingRewardsCount: rewards.filter((rw) => rw.status === "PENDING").length,
        approvedRewardsCount: rewards.filter((rw) =>
          ["APPROVED", "REDEEMED"].includes(rw.status)
        ).length,
      },
      rules: rules.map((r) => ({
        ...r,
        rewardValue: Number(r.rewardValue),
        referredBonusValue: Number(r.referredBonusValue),
      })),
      referrals: referrals.map((r) => ({
        id: r.id,
        code: r.referralCode.code,
        combination: r.combination,
        status: r.status,
        purchaseStatus: r.purchaseStatus,
        employerVerified: r.employerVerified,
        eligibleAt: r.eligibleAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        referrerUser: r.referrerUser,
        referredUser: r.referredUser,
        reward: r.reward
          ? {
              id: r.reward.id,
              rewardType: r.reward.rewardType,
              rewardValue: Number(r.reward.rewardValue),
              remainingValue: Number(r.reward.remainingValue),
              status: r.reward.status,
            }
          : null,
      })),
      transactions: transactions.map((t) => ({
        id: t.id,
        type: t.type,
        rewardType: t.rewardType,
        amount: Number(t.amount),
        description: t.description,
        user: t.user,
        createdAt: t.createdAt.toISOString(),
      })),
    };
  },

  async adminUpdateRules(adminUserId: string, body: unknown) {
    const payload = updateRulesPayloadSchema.parse(body);

    const updated = await prisma.$transaction(async (tx) => {
      const results = [];
      for (const item of payload.rules) {
        const row = await tx.referralRule.upsert({
          where: { combination: item.combination },
          update: {
            isProgramActive: payload.isProgramActive,
            isEnabled: item.isEnabled,
            eligiblePlanCodes: item.eligiblePlanCodes ?? Prisma.JsonNull,
            rewardType: item.rewardType,
            rewardValue: item.rewardValue,
            referredBonusType: item.referredBonusType ?? null,
            referredBonusValue: item.referredBonusValue ?? 0,
            approvalMode: item.approvalMode,
            rewardExpiryDays: item.rewardExpiryDays ?? null,
            reverseOnRefund: item.reverseOnRefund,
            cashbackEnabled: false,
          },
          create: {
            combination: item.combination,
            isProgramActive: payload.isProgramActive,
            isEnabled: item.isEnabled,
            eligiblePlanCodes: item.eligiblePlanCodes ?? Prisma.JsonNull,
            rewardType: item.rewardType,
            rewardValue: item.rewardValue,
            referredBonusType: item.referredBonusType ?? null,
            referredBonusValue: item.referredBonusValue ?? 0,
            approvalMode: item.approvalMode,
            rewardExpiryDays: item.rewardExpiryDays ?? null,
            reverseOnRefund: item.reverseOnRefund,
            cashbackEnabled: false,
          },
        });
        results.push({
          ...row,
          rewardValue: Number(row.rewardValue),
          referredBonusValue: Number(row.referredBonusValue),
        });
      }

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "REFERRAL_RULES_UPDATED",
        entityType: "ReferralRule",
        entityId: "PROGRAM_SETTINGS",
        metadata: { isProgramActive: payload.isProgramActive },
      });

      return results;
    });

    return updated;
  },

  async adminApproveReward(adminUserId: string, rewardId: string) {
    return prisma.$transaction(async (tx) => {
      const reward = await tx.referralReward.findUnique({
        where: { id: rewardId },
        include: { referral: true },
      });
      if (!reward) throw new AppError("Referral reward not found", 404);
      if (reward.status !== "PENDING") {
        throw new AppError(`Reward is already ${reward.status}`, 409);
      }

      const now = new Date();
      const updated = await tx.referralReward.update({
        where: { id: reward.id },
        data: {
          status: "APPROVED",
          approvedByAdminId: adminUserId,
          approvedAt: now,
        },
      });

      await tx.referral.update({
        where: { id: reward.referralId },
        data: { status: "REWARDED" },
      });

      await tx.referralTransaction.create({
        data: {
          rewardId: reward.id,
          userId: reward.beneficiaryUserId,
          type: "CREDIT",
          rewardType: reward.rewardType,
          amount: Number(reward.rewardValue),
          description: "Referral reward approved by Admin",
          idempotencyKey: `ref-credit:${reward.id}`,
        },
      });

      await createNotification(tx, {
        userId: reward.beneficiaryUserId,
        type: "SYSTEM",
        title: "Referral Reward Approved",
        message: `Your referral reward (${Number(reward.rewardValue)} ${reward.rewardType.replaceAll("_", " ")}) has been approved.`,
        link: "/job-seeker/referrals",
        entityType: "ReferralReward",
        entityId: reward.id,
      });

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "REFERRAL_REWARD_APPROVED",
        entityType: "ReferralReward",
        entityId: reward.id,
      });

      return {
        ...updated,
        rewardValue: Number(updated.rewardValue),
        remainingValue: Number(updated.remainingValue),
      };
    });
  },

  async adminRejectReward(adminUserId: string, rewardId: string, reason: string) {
    const cleanReason = reason?.trim();
    if (!cleanReason || cleanReason.length < 3) {
      throw new AppError("Rejection reason is required", 400);
    }
    return prisma.$transaction(async (tx) => {
      const reward = await tx.referralReward.findUnique({
        where: { id: rewardId },
      });
      if (!reward) throw new AppError("Referral reward not found", 404);
      if (reward.status !== "PENDING") {
        throw new AppError(`Reward is already ${reward.status}`, 409);
      }

      const updated = await tx.referralReward.update({
        where: { id: reward.id },
        data: {
          status: "REJECTED",
          remainingValue: 0,
          reversalReason: cleanReason,
        },
      });

      await tx.referral.update({
        where: { id: reward.referralId },
        data: {
          status: "REJECTED",
          rejectionReason: cleanReason,
        },
      });

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "REFERRAL_REWARD_REJECTED",
        entityType: "ReferralReward",
        entityId: reward.id,
        metadata: { reason: cleanReason },
      });

      return updated;
    });
  },

  async adminReverseReferral(
    adminUserId: string,
    referralId: string,
    reason: string
  ) {
    const cleanReason = reason?.trim() || "Payment refunded or reversed";
    return prisma.$transaction(async (tx) => {
      const referral = await tx.referral.findUnique({
        where: { id: referralId },
        include: { reward: true },
      });
      if (!referral) throw new AppError("Referral not found", 404);
      if (referral.status === "REVERSED") {
        throw new AppError("Referral is already reversed", 409);
      }

      await tx.referral.update({
        where: { id: referral.id },
        data: {
          status: "REVERSED",
          purchaseStatus: "REFUNDED",
          rejectionReason: cleanReason,
        },
      });

      if (referral.reward && referral.reward.status !== "REVERSED") {
        const revAmount = Number(referral.reward.rewardValue);
        await tx.referralReward.update({
          where: { id: referral.reward.id },
          data: {
            status: "REVERSED",
            remainingValue: 0,
            reversalReason: cleanReason,
          },
        });

        await tx.referralTransaction.create({
          data: {
            rewardId: referral.reward.id,
            userId: referral.reward.beneficiaryUserId,
            type: "REVERSAL",
            rewardType: referral.reward.rewardType,
            amount: revAmount,
            description: `Referral reward reversed: ${cleanReason}`,
            idempotencyKey: `ref-rev:${referral.reward.id}:${randomUUID().slice(0, 8)}`,
          },
        });
      }

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "REFERRAL_REVERSED",
        entityType: "Referral",
        entityId: referral.id,
        metadata: { reason: cleanReason },
      });

      return { reversed: true };
    });
  },
};

