import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "../config/database";
import { env } from "../config/env";
import { AppError } from "../utils/AppError";
import { createNotification } from "./notification.service";
import { referralService } from "./referral.service";
import {
  entitlementService,
  findEligibleActiveSubscription,
  syncAndLockUserSubscriptions,
} from "./entitlement.service";
import { assertValidCurrencyPrecision } from "./currency.service";

const checkoutSchema = z.object({
  planId: z.string().min(1, "Plan ID is required"),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "Currency code must be a 3-letter ISO code")
    .transform((v) => v.toUpperCase())
    .optional(),
  billingCycle: z.enum(["monthly", "plan_default"]).optional(),
  mode: z.enum(["NEW", "RENEW"]).default("NEW"),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

function addMonthsSafe(baseDate: Date, months: number): Date {
  const result = new Date(baseDate.getTime());
  const targetMonth = result.getMonth() + months;
  const day = result.getDate();
  result.setMonth(targetMonth);
  // Clamp month-end overflow (e.g., Jan 31 + 1 month -> Feb 28/29)
  if (result.getDate() < day) {
    result.setDate(0);
  }
  return result;
}

function formatDurationCode(durationMonths: number): string {
  return durationMonths === 1 ? "1_MONTH" : `${durationMonths}_MONTHS`;
}

function formatPlanDto(p: {
  id: string;
  code: string;
  name: string;
  audience: string;
  description: string;
  price: Prisma.Decimal;
  durationMonths: number;
  monthlyPrice: Prisma.Decimal;
  yearlyPrice: Prisma.Decimal;
  currency: string;
  applicationLimit: number;
  isUnlimitedApplications: boolean;
  jobPostLimit: number | null;
  isUnlimitedJobPosts: boolean;
  talentSearchAccess: boolean;
  talentSearchLimit: number | null;
  viewApplicantsAccess: boolean;
  chatAccess: boolean;
  newsPostAccess: boolean;
  portfolioAccess: boolean;
  featuredProfileAccess: boolean;
  featuredJobAccess: boolean;
  features: Prisma.JsonValue;
  isActive: boolean;
  isPopular: boolean;
  createdAt: Date;
  updatedAt: Date;
  planPrices?: Array<{
    id: string;
    currencyCode: string;
    price: Prisma.Decimal;
    isActive: boolean;
    currency: {
      symbol: string;
      name: string;
      decimalPlaces: number;
    };
  }>;
}, requestedCurrency?: string) {
  const prices = (p.planPrices ?? []).map((pp) => ({
    currencyCode: pp.currencyCode,
    price: Number(pp.price),
    symbol: pp.currency.symbol,
    name: pp.currency.name,
    decimalPlaces: pp.currency.decimalPlaces,
  }));

  const targetCode = requestedCurrency?.trim().toUpperCase();
  const matchedPrice = targetCode
    ? prices.find((pp) => pp.currencyCode === targetCode)
    : prices.find((pp) => pp.currencyCode === p.currency) ?? {
        currencyCode: p.currency,
        price: Number(p.price),
        symbol: "₹",
        name: "Indian Rupee",
        decimalPlaces: 2,
      };

  return {
    ...p,
    price: Number(p.price),
    monthlyPrice: Number(p.monthlyPrice),
    yearlyPrice: Number(p.yearlyPrice),
    jobPostLimit: p.jobPostLimit ?? 0,
    prices,
    displayCurrency: targetCode ?? p.currency,
    displayPrice: matchedPrice ? matchedPrice.price : null,
    isAvailableInRequestedCurrency: targetCode ? Boolean(matchedPrice) : true,
  };
}

function formatSubscriptionDto(s: {
  id: string;
  userId: string;
  planId: string;
  billingCycle: string;
  pricePaid: Prisma.Decimal;
  currency: string;
  status: string;
  startsAt: Date;
  endsAt: Date;
  cancelledAt: Date | null;
  revokedAt: Date | null;
  isTestSubscription: boolean;
  renewalOfSubscriptionId: string | null;
  planCodeSnapshot: string;
  planNameSnapshot: string;
  durationMonthsSnapshot: number;
  priceSnapshot: Prisma.Decimal;
  applicationLimitSnapshot: number;
  isUnlimitedApplicationsSnapshot: boolean;
  jobPostLimitSnapshot: number;
  isUnlimitedJobPostsSnapshot: boolean;
  talentSearchAccessSnapshot: boolean;
  talentSearchLimitSnapshot: number | null;
  viewApplicantsAccessSnapshot: boolean;
  chatAccessSnapshot: boolean;
  newsPostAccessSnapshot: boolean;
  portfolioAccessSnapshot: boolean;
  featuredProfileAccessSnapshot: boolean;
  featuredJobAccessSnapshot: boolean;
  applicationsUsed: number;
  jobPostsUsed: number;
  jobPostsReserved: number;
  createdAt: Date;
  updatedAt: Date;
  plan: {
    id: string;
    code: string;
    name: string;
    audience: string;
    price: Prisma.Decimal;
    durationMonths: number;
    monthlyPrice: Prisma.Decimal;
    yearlyPrice: Prisma.Decimal;
    currency: string;
  };
}) {
  return {
    ...s,
    pricePaid: Number(s.pricePaid),
    priceSnapshot: Number(s.priceSnapshot),
    plan: {
      ...s.plan,
      price: Number(s.plan.price),
      monthlyPrice: Number(s.plan.monthlyPrice),
      yearlyPrice: Number(s.plan.yearlyPrice),
    },
  };
}

export interface SubscriptionActivationInput {
  userId: string;
  planId: string;
  currency?: string;
  billingCycle?: "monthly" | "yearly" | "plan_default";
  mode?: "NEW" | "RENEW";
  idempotencyKey?: string;
  provider: string;
  transactionRef?: string;
  isTestPayment: boolean;
  metadata?: Prisma.InputJsonValue;
}

export const billingService = {
  async listActivePlans(
    audience?: "JOB_SEEKER" | "EMPLOYER",
    requestedCurrency?: string
  ) {
    const plans = await prisma.membershipPlan.findMany({
      where: {
        isActive: true,
        durationMonths: { in: [1, 2, 3] },
        ...(audience ? { audience } : {}),
      },
      include: {
        planPrices: {
          where: {
            isActive: true,
            currency: { isActive: true },
          },
          include: {
            currency: {
              select: {
                symbol: true,
                name: true,
                decimalPlaces: true,
                sortOrder: true,
              },
            },
          },
          orderBy: { currency: { sortOrder: "asc" } },
        },
      },
      orderBy: [{ audience: "asc" }, { durationMonths: "asc" }, { price: "asc" }],
    });

    return plans.map((p) => formatPlanDto(p, requestedCurrency));
  },

  async getMySubscriptionAndEntitlements(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (!user) throw new AppError("User not found", 404);

    const now = new Date();
    const [eligibleActive, scheduledSub, history, entitlements] =
      await Promise.all([
        findEligibleActiveSubscription(prisma, userId, now),
        prisma.subscription.findFirst({
          where: {
            userId,
            status: "SCHEDULED",
            revokedAt: null,
            endsAt: { gt: now },
          },
          orderBy: { startsAt: "asc" },
          include: {
            plan: {
              select: {
                id: true,
                code: true,
                name: true,
                audience: true,
                price: true,
                durationMonths: true,
                monthlyPrice: true,
                yearlyPrice: true,
                currency: true,
              },
            },
          },
        }),
        prisma.subscription.findMany({
          where: { userId },
          orderBy: { createdAt: "desc" },
          include: {
            plan: {
              select: { name: true, code: true, durationMonths: true },
            },
          },
        }),
        entitlementService.getEffectiveEntitlements(userId),
      ]);

    const currentSubscription = eligibleActive
      ? await prisma.subscription.findUnique({
          where: { id: eligibleActive.id },
          include: {
            plan: {
              select: {
                id: true,
                code: true,
                name: true,
                audience: true,
                price: true,
                durationMonths: true,
                monthlyPrice: true,
                yearlyPrice: true,
                currency: true,
              },
            },
          },
        })
      : null;

    return {
      currentSubscription: currentSubscription
        ? formatSubscriptionDto(currentSubscription)
        : null,
      scheduledRenewal: scheduledSub
        ? formatSubscriptionDto(scheduledSub)
        : null,
      entitlements,
      history: history.map((h) => ({
        ...h,
        pricePaid: Number(h.pricePaid),
        priceSnapshot: Number(h.priceSnapshot),
      })),
    };
  },

  async listMyPayments(userId: string) {
    const payments = await prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      include: {
        subscription: {
          select: {
            billingCycle: true,
            planNameSnapshot: true,
            durationMonthsSnapshot: true,
            plan: { select: { name: true } },
          },
        },
      },
    });

    return payments.map((p) => ({
      ...p,
      amount: Number(p.amount),
      planName:
        p.subscription?.planNameSnapshot ||
        p.subscription?.plan.name ||
        "Membership",
      billingCycle: p.subscription?.billingCycle ?? "1_MONTH",
      durationMonths: p.subscription?.durationMonthsSnapshot ?? 1,
    }));
  },

  async activateSubscriptionTransaction(input: SubscriptionActivationInput) {
    const mode = input.mode ?? "NEW";

    try {
      return await prisma.$transaction(async (tx) => {
        if (input.idempotencyKey) {
          const existingPayment = await tx.payment.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            include: {
              subscription: {
                include: {
                  plan: {
                    select: {
                      id: true,
                      code: true,
                      name: true,
                      audience: true,
                      price: true,
                      durationMonths: true,
                      monthlyPrice: true,
                      yearlyPrice: true,
                      currency: true,
                    },
                  },
                },
              },
            },
          });

          if (existingPayment) {
            if (existingPayment.userId !== input.userId) {
              throw new AppError("Conflicting payment idempotency key.", 409);
            }
            if (existingPayment.subscription) {
              return {
                idempotentReplay: true,
                subscription: formatSubscriptionDto(existingPayment.subscription),
                payment: {
                  ...existingPayment,
                  amount: Number(existingPayment.amount),
                },
              };
            }
          }
        }

        const now = new Date();
        await syncAndLockUserSubscriptions(tx, input.userId, now);

        const user = await tx.user.findUnique({
          where: { id: input.userId },
          select: { id: true, role: true, status: true },
        });
        if (!user || user.status !== "ACTIVE") {
          throw new AppError("Active user account not found", 404);
        }

        const plan = await tx.membershipPlan.findFirst({
          where: {
            OR: [{ id: input.planId }, { code: input.planId }],
            isActive: true,
          },
        });

        if (!plan) {
          throw new AppError("Membership plan not found or inactive", 404);
        }

        if (![1, 2, 3].includes(plan.durationMonths)) {
          throw new AppError(
            "Annual or legacy membership durations are no longer available for new purchases. Please select a 1, 2, or 3-month plan.",
            400
          );
        }

        if (plan.audience !== user.role) {
          throw new AppError(
            "This membership plan is not available for your account role",
            403
          );
        }

        if (
          input.billingCycle &&
          input.billingCycle !== "plan_default"
        ) {
          if (
            (input.billingCycle === "monthly" && plan.durationMonths !== 1) ||
            (input.billingCycle === "yearly" && plan.durationMonths !== 12)
          ) {
            throw new AppError(
              `Selected billing cycle does not match this plan's ${plan.durationMonths}-month duration.`,
              400
            );
          }
        }

        const targetCurrency = (input.currency ?? "INR").trim().toUpperCase();
        const currencyRow = await tx.supportedCurrency.findFirst({
          where: { code: targetCurrency, isActive: true },
        });
        if (!currencyRow) {
          throw new AppError(
            `Currency ${targetCurrency} is not supported or inactive.`,
            400
          );
        }

        const planPriceRow = await tx.membershipPlanPrice.findUnique({
          where: {
            planId_currencyCode: {
              planId: plan.id,
              currencyCode: targetCurrency,
            },
          },
        });

        let amount: number;
        if (planPriceRow) {
          if (!planPriceRow.isActive) {
            throw new AppError(
              `Plan "${plan.name}" is currently unavailable in ${targetCurrency}.`,
              400
            );
          }
          amount = Number(planPriceRow.price);
        } else if (targetCurrency === "INR") {
          amount = Number(plan.price);
        } else {
          throw new AppError(
            `Plan "${plan.name}" does not have a configured price in ${targetCurrency}.`,
            400
          );
        }

        assertValidCurrencyPrecision(
          amount,
          currencyRow.decimalPlaces,
          targetCurrency
        );
        if (amount <= 0) {
          throw new AppError(
            "Membership plan price must be configured above 0.",
            400
          );
        }

        const activeSub = await tx.subscription.findFirst({
          where: {
            userId: input.userId,
            status: "ACTIVE",
            revokedAt: null,
            endsAt: { gt: now },
          },
          orderBy: { endsAt: "desc" },
        });

        const existingScheduled = await tx.subscription.findFirst({
          where: {
            userId: input.userId,
            status: "SCHEDULED",
            revokedAt: null,
            endsAt: { gt: now },
          },
        });

        if (existingScheduled) {
          throw new AppError(
            "A renewal is already scheduled for your account.",
            409
          );
        }

        let targetStatus: "ACTIVE" | "SCHEDULED" = "ACTIVE";
        let startsAt = now;
        let renewalOfSubscriptionId: string | null = null;

        if (activeSub) {
          if (mode !== "RENEW") {
            throw new AppError(
              "You already have an active subscription. Renew to queue your next period after expiry.",
              409
            );
          }
          if (activeSub.planId !== plan.id) {
            throw new AppError(
              "Early plan upgrades before your current subscription expires are currently deferred.",
              409
            );
          }
          targetStatus = "SCHEDULED";
          startsAt = activeSub.endsAt;
          renewalOfSubscriptionId = activeSub.id;
        }

        const endsAt = addMonthsSafe(startsAt, plan.durationMonths);
        const billingCycle = formatDurationCode(plan.durationMonths);

        const subscription = await tx.subscription.create({
          data: {
            userId: input.userId,
            planId: plan.id,
            billingCycle,
            pricePaid: amount,
            currency: targetCurrency,
            status: targetStatus,
            startsAt,
            endsAt,
            isTestSubscription: input.isTestPayment,
            renewalOfSubscriptionId,
            planCodeSnapshot: plan.code,
            planNameSnapshot: plan.name,
            durationMonthsSnapshot: plan.durationMonths,
            priceSnapshot: amount,
            applicationLimitSnapshot: plan.applicationLimit,
            isUnlimitedApplicationsSnapshot: plan.isUnlimitedApplications,
            jobPostLimitSnapshot: plan.jobPostLimit ?? 0,
            isUnlimitedJobPostsSnapshot: plan.isUnlimitedJobPosts,
            talentSearchAccessSnapshot: plan.talentSearchAccess,
            talentSearchLimitSnapshot: plan.talentSearchLimit,
            viewApplicantsAccessSnapshot: plan.viewApplicantsAccess,
            chatAccessSnapshot: plan.chatAccess,
            newsPostAccessSnapshot: plan.newsPostAccess,
            portfolioAccessSnapshot: plan.portfolioAccess,
            featuredProfileAccessSnapshot: plan.featuredProfileAccess,
            featuredJobAccessSnapshot: plan.featuredJobAccess,
          },
          include: {
            plan: {
              select: {
                id: true,
                code: true,
                name: true,
                audience: true,
                price: true,
                durationMonths: true,
                monthlyPrice: true,
                yearlyPrice: true,
                currency: true,
              },
            },
          },
        });

        const txnRef =
          input.transactionRef ||
          `${input.isTestPayment ? "TEST-TXN" : "TXN"}-${randomUUID().slice(0, 12).toUpperCase()}`;

        const payment = await tx.payment.create({
          data: {
            userId: input.userId,
            subscriptionId: subscription.id,
            provider: input.provider,
            transactionRef: txnRef,
            invoiceNumber: `INV-${new Date().getFullYear()}-${randomUUID().slice(0, 8).toUpperCase()}`,
            idempotencyKey: input.idempotencyKey ?? null,
            amount,
            currency: targetCurrency,
            status: "CONFIRMED",
            isTestPayment: input.isTestPayment,
            paidAt: now,
            metadata: input.metadata ?? {
              planCode: plan.code,
              durationMonths: plan.durationMonths,
              mode,
            },
          },
        });

        await createNotification(tx, {
          userId: input.userId,
          type: "MEMBERSHIP_UPDATE",
          title:
            targetStatus === "SCHEDULED"
              ? `Renewal Scheduled (${plan.name})`
              : `Membership Activated (${plan.name})`,
          message:
            targetStatus === "SCHEDULED"
              ? `Your ${plan.name} (${plan.durationMonths}-month) renewal is scheduled from ${startsAt.toLocaleDateString("en-IN")} to ${endsAt.toLocaleDateString("en-IN")}.`
              : `Your ${plan.name} (${plan.durationMonths}-month) plan is now active until ${endsAt.toLocaleDateString("en-IN")}.`,
          link:
            user.role === "EMPLOYER"
              ? "/employer/membership"
              : "/job-seeker/membership",
          entityType: "Subscription",
          entityId: subscription.id,
        });

        await referralService.handleQualifyingPurchase(tx, {
          userId: input.userId,
          userRole: user.role,
          subscriptionId: subscription.id,
          paymentId: payment.id,
          planCode: plan.code,
          isTestPayment: input.isTestPayment,
        });

        return {
          idempotentReplay: false,
          subscription: formatSubscriptionDto(subscription),
          payment: {
            ...payment,
            amount: Number(payment.amount),
          },
        };
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new AppError(
          "Duplicate subscription activation request detected.",
          409
        );
      }
      throw error;
    }
  },

  async activateFreeTestingPlan(userId: string, body: unknown) {
    const { planId } = z
      .object({
        planId: z.string().trim().min(1, "Plan ID is required"),
      })
      .parse(body);

    const now = new Date();

    return prisma.$transaction(async (tx) => {
      await syncAndLockUserSubscriptions(tx, userId, now);

      const [programSetting, allowlistSetting, user] = await Promise.all([
        tx.platformSetting.findUnique({
          where: { key: "free_testing_program_enabled" },
          select: { value: true },
        }),
        tx.platformSetting.findUnique({
          where: { key: "free_testing_allowed_emails" },
          select: { value: true },
        }),
        tx.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true, role: true, status: true },
        }),
      ]);

      if (programSetting?.value?.trim().toLowerCase() === "false") {
        throw new AppError(
          "The Free Testing Membership program is currently disabled by Admin.",
          403
        );
      }

      if (
        !user ||
        user.status !== "ACTIVE" ||
        (user.role !== "JOB_SEEKER" && user.role !== "EMPLOYER")
      ) {
        throw new AppError(
          "Your account is not authorized to activate a Free Testing Membership.",
          403
        );
      }

      const rawAllowlist = allowlistSetting?.value?.trim();
      if (rawAllowlist) {
        const allowedSet = new Set(
          rawAllowlist
            .split(",")
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean)
        );
        if (
          allowedSet.size > 0 &&
          !allowedSet.has((user.email ?? "").toLowerCase())
        ) {
          throw new AppError(
            "Your account is not on the authorized testing allowlist.",
            403
          );
        }
      }

      const plan = await tx.membershipPlan.findFirst({
        where: {
          OR: [{ id: planId }, { code: planId }],
          isActive: true,
        },
      });

      if (!plan) {
        throw new AppError("Membership plan not found or inactive.", 404);
      }

      if (![1, 2, 3].includes(plan.durationMonths)) {
        throw new AppError(
          "Only 1, 2, or 3-month membership durations are available.",
          400
        );
      }

      if (plan.audience !== user.role) {
        throw new AppError(
          "This membership plan is not available for your account role.",
          403
        );
      }

      if (Number(plan.price) !== 0) {
        throw new AppError(
          "Only approved ₹0 testing plans can be activated without payment.",
          400
        );
      }

      const existingSub = await tx.subscription.findFirst({
        where: {
          userId,
          status: { in: ["ACTIVE", "SCHEDULED"] },
          revokedAt: null,
          endsAt: { gt: now },
        },
      });

      if (existingSub) {
        throw new AppError(
          "You already have an active or scheduled subscription.",
          409
        );
      }

      const endsAt = addMonthsSafe(now, plan.durationMonths);

      const subscription = await tx.subscription.create({
        data: {
          userId,
          planId: plan.id,
          billingCycle: "FREE_TESTING",
          pricePaid: 0,
          currency: plan.currency,
          status: "ACTIVE",
          startsAt: now,
          endsAt,
          isTestSubscription: true,
          planNameSnapshot: plan.name,
          planCodeSnapshot: plan.code,
          durationMonthsSnapshot: plan.durationMonths,
          priceSnapshot: 0,
          applicationLimitSnapshot: plan.applicationLimit,
          isUnlimitedApplicationsSnapshot: plan.isUnlimitedApplications,
          jobPostLimitSnapshot: plan.jobPostLimit ?? 0,
          isUnlimitedJobPostsSnapshot: plan.isUnlimitedJobPosts,
          talentSearchAccessSnapshot: plan.talentSearchAccess,
          talentSearchLimitSnapshot: plan.talentSearchLimit,
          viewApplicantsAccessSnapshot: plan.viewApplicantsAccess,
          chatAccessSnapshot: plan.chatAccess,
          newsPostAccessSnapshot: plan.newsPostAccess,
          portfolioAccessSnapshot: plan.portfolioAccess,
          featuredProfileAccessSnapshot: plan.featuredProfileAccess,
          featuredJobAccessSnapshot: plan.featuredJobAccess,
        },
        include: {
          plan: {
            select: {
              id: true,
              code: true,
              name: true,
              audience: true,
              price: true,
              durationMonths: true,
              monthlyPrice: true,
              yearlyPrice: true,
              currency: true,
            },
          },
        },
      });

      await createNotification(tx, {
        userId,
        type: "MEMBERSHIP_UPDATE",
        title: "Free Testing Membership Activated",
        message: `Your ${plan.name} (${plan.durationMonths} month${plan.durationMonths === 1 ? "" : "s"}) testing membership is now active until ${endsAt.toLocaleDateString("en-IN")}.`,
        link:
          user.role === "EMPLOYER"
            ? "/employer/membership"
            : "/job-seeker/membership",
        entityType: "Subscription",
        entityId: subscription.id,
      });

      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          action: "FREE_TESTING_PLAN_ACTIVATED",
          entityType: "Subscription",
          entityId: subscription.id,
          metadata: {
            planId: plan.id,
            planCode: plan.code,
            durationMonths: plan.durationMonths,
          },
        },
      });

      return {
        subscription: formatSubscriptionDto(subscription),
      };
    });
  },

  async testCheckout(userId: string, body: unknown) {
    if (env.NODE_ENV === "production") {
      throw new AppError(
        "Test payment checkout is disabled in production. Configure a live payment provider.",
        403
      );
    }

    const { planId, currency, billingCycle, mode, idempotencyKey } =
      checkoutSchema.parse(body);

    return this.activateSubscriptionTransaction({
      userId,
      planId,
      currency,
      billingCycle,
      mode,
      idempotencyKey,
      provider: "TEST_GATEWAY",
      isTestPayment: true,
      metadata: {
        mode: "DEVELOPMENT_TEST_CHECKOUT",
        requestedMode: mode,
        currency: currency ?? "INR",
      },
    });
  },
};
