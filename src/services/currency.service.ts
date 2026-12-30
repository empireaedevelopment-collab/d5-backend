import type { IncomingHttpHeaders } from "node:http";
import { z } from "zod";
import { prisma } from "../config/database";
import { Prisma } from "../generated/prisma/client";
import { AppError } from "../utils/AppError";
import { recordAuditLog } from "./audit.service";

const currencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, "Currency code must be a 3-letter ISO code")
  .transform((v) => v.toUpperCase());

export const upsertCurrencySchema = z.object({
  code: currencyCodeSchema,
  name: z.string().trim().min(2).max(80),
  symbol: z.string().trim().min(1).max(12),
  decimalPlaces: z.coerce.number().int().min(0).max(3).default(2),
  countryCodes: z
    .array(
      z
        .string()
        .trim()
        .regex(/^[A-Za-z]{2}$/, "Country codes must be 2-letter ISO codes")
        .transform((v) => v.toUpperCase())
    )
    .optional()
    .default([]),
  isActive: z.boolean().optional().default(true),
  isDefault: z.boolean().optional().default(false),
  sortOrder: z.coerce.number().int().min(0).max(999).optional().default(0),
});

export const updateCurrencySchema = upsertCurrencySchema
  .omit({ code: true })
  .partial();

export const setPlanPricesSchema = z.object({
  prices: z
    .array(
      z.object({
        currencyCode: currencyCodeSchema,
        price: z.coerce.number().finite().min(0),
        isActive: z.boolean().optional().default(true),
      })
    )
    .min(1, "At least one currency price entry is required"),
});

export function assertValidCurrencyPrecision(
  amount: number,
  decimalPlaces: number,
  currencyCode: string
) {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new AppError(
      `Invalid amount for ${currencyCode}. Amount must be non-negative.`,
      400
    );
  }
  const factor = 10 ** decimalPlaces;
  const scaled = amount * factor;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    throw new AppError(
      `${currencyCode} supports at most ${decimalPlaces} decimal place${decimalPlaces === 1 ? "" : "s"}.`,
      400
    );
  }
}

const COUNTRY_NAME_TO_ISO2: Record<string, string> = {
  INDIA: "IN",
  "UNITED STATES": "US",
  "UNITED STATES OF AMERICA": "US",
  USA: "US",
  "UNITED KINGDOM": "GB",
  UK: "GB",
  "GREAT BRITAIN": "GB",
  "UNITED ARAB EMIRATES": "AE",
  UAE: "AE",
  "SAUDI ARABIA": "SA",
  KSA: "SA",
  GERMANY: "DE",
  FRANCE: "FR",
  IRELAND: "IE",
  NETHERLANDS: "NL",
  ITALY: "IT",
  SPAIN: "ES",
  BELGIUM: "BE",
  AUSTRIA: "AT",
  PORTUGAL: "PT",
  FINLAND: "FI",
};

export function normalizeCountryToIso2(
  rawCountry: string | null | undefined
): string | null {
  const cleaned = rawCountry?.trim().toUpperCase();
  if (!cleaned || cleaned === "XX" || cleaned === "T1") {
    return null;
  }
  if (/^[A-Z]{2}$/.test(cleaned)) {
    return cleaned;
  }
  return COUNTRY_NAME_TO_ISO2[cleaned] ?? null;
}

export function detectCountryCodeFromHeaders(
  headers: IncomingHttpHeaders
): string | null {
  const candidates = [
    headers["cf-ipcountry"],
    headers["x-vercel-ip-country"],
    headers["x-country-code"],
  ];

  for (const raw of candidates) {
    if (typeof raw === "string") {
      const iso = normalizeCountryToIso2(raw);
      if (iso) return iso;
    }
  }

  return null;
}

function formatCurrencyDto(c: {
  code: string;
  name: string;
  symbol: string;
  decimalPlaces: number;
  countryCodes: Prisma.JsonValue | null;
  isActive: boolean;
  isDefault: boolean;
  sortOrder: number;
}) {
  return {
    code: c.code,
    name: c.name,
    symbol: c.symbol,
    decimalPlaces: c.decimalPlaces,
    countryCodes: Array.isArray(c.countryCodes)
      ? (c.countryCodes as string[])
      : [],
    isActive: c.isActive,
    isDefault: c.isDefault,
    sortOrder: c.sortOrder,
  };
}

export const currencyService = {
  async listActiveCurrencies() {
    const rows = await prisma.supportedCurrency.findMany({
      where: { isActive: true },
      orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { code: "asc" }],
    });
    return rows.map(formatCurrencyDto);
  },

  async listAllCurrencies() {
    const rows = await prisma.supportedCurrency.findMany({
      orderBy: [{ isDefault: "desc" }, { sortOrder: "asc" }, { code: "asc" }],
    });
    return rows.map(formatCurrencyDto);
  },

  async resolveCurrencyForRequest(params: {
    requestedCurrency?: string;
    userId?: string;
    headers: IncomingHttpHeaders;
  }) {
    const activeCurrencies = await this.listActiveCurrencies();
    const byCode = new Map(activeCurrencies.map((c) => [c.code, c]));

    const reqCode = params.requestedCurrency?.trim().toUpperCase();
    if (reqCode && byCode.has(reqCode)) {
      return {
        currency: byCode.get(reqCode)!,
        source: "REQUEST" as const,
        detectedCountry: detectCountryCodeFromHeaders(params.headers),
      };
    }

    let userCountry: string | null = null;
    if (params.userId) {
      const user = await prisma.user.findUnique({
        where: { id: params.userId },
        select: {
          preferredCurrency: true,
          jobSeekerProfile: { select: { country: true } },
          employerProfile: { select: { country: true } },
        },
      });
      const pref = user?.preferredCurrency?.toUpperCase();
      if (pref && byCode.has(pref)) {
        return {
          currency: byCode.get(pref)!,
          source: "USER_PREFERENCE" as const,
          detectedCountry: detectCountryCodeFromHeaders(params.headers),
        };
      }
      userCountry = normalizeCountryToIso2(
        user?.jobSeekerProfile?.country || user?.employerProfile?.country
      );
    }

    const headerCountry = detectCountryCodeFromHeaders(params.headers);
    if (headerCountry) {
      const matched = activeCurrencies.find((c) =>
        c.countryCodes.includes(headerCountry)
      );
      if (matched) {
        return {
          currency: matched,
          source: "COUNTRY_HEADER" as const,
          detectedCountry: headerCountry,
        };
      }
    }

    if (userCountry) {
      const matched = activeCurrencies.find((c) =>
        c.countryCodes.includes(userCountry)
      );
      if (matched) {
        return {
          currency: matched,
          source: "REGISTERED_COUNTRY" as const,
          detectedCountry: userCountry,
        };
      }
    }

    const detectedCountry = headerCountry ?? userCountry;

    const fallback =
      activeCurrencies.find((c) => c.isDefault) ||
      byCode.get("INR") ||
      activeCurrencies[0];

    return {
      currency: fallback ?? {
        code: "INR",
        name: "Indian Rupee",
        symbol: "₹",
        decimalPlaces: 2,
        countryCodes: ["IN"],
        isActive: true,
        isDefault: true,
        sortOrder: 1,
      },
      source: "DEFAULT" as const,
      detectedCountry,
    };
  },

  async setUserPreferredCurrency(userId: string, rawCode: unknown) {
    const code = currencyCodeSchema.parse(rawCode);
    const currency = await prisma.supportedCurrency.findFirst({
      where: { code, isActive: true },
    });
    if (!currency) {
      throw new AppError(`Currency ${code} is not supported or inactive.`, 400);
    }

    await prisma.user.update({
      where: { id: userId },
      data: { preferredCurrency: code },
    });

    return formatCurrencyDto(currency);
  },

  async upsertCurrency(adminUserId: string, body: unknown) {
    const payload = upsertCurrencySchema.parse(body);

    const saved = await prisma.$transaction(async (tx) => {
      if (payload.isDefault) {
        await tx.supportedCurrency.updateMany({
          where: { isDefault: true, code: { not: payload.code } },
          data: { isDefault: false },
        });
      }

      const row = await tx.supportedCurrency.upsert({
        where: { code: payload.code },
        create: {
          code: payload.code,
          name: payload.name,
          symbol: payload.symbol,
          decimalPlaces: payload.decimalPlaces,
          countryCodes: payload.countryCodes,
          isActive: payload.isDefault ? true : payload.isActive,
          isDefault: payload.isDefault,
          sortOrder: payload.sortOrder,
        },
        update: {
          name: payload.name,
          symbol: payload.symbol,
          decimalPlaces: payload.decimalPlaces,
          countryCodes: payload.countryCodes,
          isActive: payload.isDefault ? true : payload.isActive,
          isDefault: payload.isDefault,
          sortOrder: payload.sortOrder,
        },
      });

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "CURRENCY_SAVED",
        entityType: "SupportedCurrency",
        entityId: row.code,
        metadata: {
          decimalPlaces: row.decimalPlaces,
          isActive: row.isActive,
          isDefault: row.isDefault,
        },
      });

      return row;
    });

    return formatCurrencyDto(saved);
  },

  async updateCurrency(adminUserId: string, rawCode: string, body: unknown) {
    const code = currencyCodeSchema.parse(rawCode);
    const payload = updateCurrencySchema.parse(body);

    const existing = await prisma.supportedCurrency.findUnique({
      where: { code },
    });
    if (!existing) {
      throw new AppError(`Currency ${code} not found.`, 404);
    }

    if (existing.isDefault && payload.isActive === false) {
      throw new AppError(
        "The default currency cannot be deactivated. Set another default currency first.",
        400
      );
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (payload.isDefault) {
        await tx.supportedCurrency.updateMany({
          where: { isDefault: true, code: { not: code } },
          data: { isDefault: false },
        });
      }

      const row = await tx.supportedCurrency.update({
        where: { code },
        data: {
          ...(payload.name !== undefined ? { name: payload.name } : {}),
          ...(payload.symbol !== undefined ? { symbol: payload.symbol } : {}),
          ...(payload.decimalPlaces !== undefined
            ? { decimalPlaces: payload.decimalPlaces }
            : {}),
          ...(payload.countryCodes !== undefined
            ? { countryCodes: payload.countryCodes }
            : {}),
          ...(payload.isActive !== undefined
            ? { isActive: payload.isDefault ? true : payload.isActive }
            : {}),
          ...(payload.isDefault !== undefined
            ? { isDefault: payload.isDefault }
            : {}),
          ...(payload.sortOrder !== undefined
            ? { sortOrder: payload.sortOrder }
            : {}),
        },
      });

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "CURRENCY_UPDATED",
        entityType: "SupportedCurrency",
        entityId: row.code,
      });

      return row;
    });

    return formatCurrencyDto(updated);
  },

  async setPlanCurrencyPrices(
    adminUserId: string,
    planId: string,
    body: unknown
  ) {
    const payload = setPlanPricesSchema.parse(body);

    const plan = await prisma.membershipPlan.findUnique({
      where: { id: planId },
    });
    if (!plan) {
      throw new AppError("Membership plan not found", 404);
    }

    const requestedCodes = Array.from(
      new Set(payload.prices.map((p) => p.currencyCode))
    );
    const currencies = await prisma.supportedCurrency.findMany({
      where: { code: { in: requestedCodes } },
    });
    const currencyMap = new Map(currencies.map((c) => [c.code, c]));

    for (const entry of payload.prices) {
      const curr = currencyMap.get(entry.currencyCode);
      if (!curr) {
        throw new AppError(
          `Currency ${entry.currencyCode} is not configured.`,
          400
        );
      }
      if (entry.isActive && !curr.isActive) {
        throw new AppError(
          `Cannot activate a price for inactive currency ${entry.currencyCode}.`,
          400
        );
      }
      assertValidCurrencyPrecision(
        entry.price,
        curr.decimalPlaces,
        curr.code
      );
    }

    const savedPrices = await prisma.$transaction(async (tx) => {
      for (const entry of payload.prices) {
        await tx.membershipPlanPrice.upsert({
          where: {
            planId_currencyCode: {
              planId: plan.id,
              currencyCode: entry.currencyCode,
            },
          },
          create: {
            planId: plan.id,
            currencyCode: entry.currencyCode,
            price: entry.price,
            isActive: entry.isActive,
          },
          update: {
            price: entry.price,
            isActive: entry.isActive,
          },
        });

        // Keep legacy INR pricing synchronized on MembershipPlan
        if (entry.currencyCode === "INR") {
          await tx.membershipPlan.update({
            where: { id: plan.id },
            data: {
              price: entry.price,
              monthlyPrice: entry.price,
              yearlyPrice: entry.price,
            },
          });
        }
      }

      await recordAuditLog(tx, {
        actorUserId: adminUserId,
        action: "PLAN_MULTI_CURRENCY_PRICES_UPDATED",
        entityType: "MembershipPlan",
        entityId: plan.id,
        metadata: {
          currencies: payload.prices.map((p) => ({
            code: p.currencyCode,
            price: p.price,
            isActive: p.isActive,
          })),
        },
      });

      return tx.membershipPlanPrice.findMany({
        where: { planId: plan.id },
        include: { currency: true },
        orderBy: { currency: { sortOrder: "asc" } },
      });
    });

    return savedPrices.map((p) => ({
      id: p.id,
      planId: p.planId,
      currencyCode: p.currencyCode,
      price: Number(p.price),
      isActive: p.isActive,
      symbol: p.currency.symbol,
      decimalPlaces: p.currency.decimalPlaces,
    }));
  },
};
