import type { Request, Response, NextFunction } from "express";
import { billingService } from "../services/billing.service";
import { currencyService } from "../services/currency.service";
import { sendSuccess } from "../utils/apiResponse";
import { getAuthUser } from "../utils/requestHelpers";

export const listBillingPlans = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const audience =
      user.role === "JOB_SEEKER" || user.role === "EMPLOYER"
        ? user.role
        : undefined;
    const requestedCurrency =
      typeof req.query.currency === "string" ? req.query.currency : undefined;
    const resolved = await currencyService.resolveCurrencyForRequest({
      requestedCurrency,
      userId: user.id,
      headers: req.headers,
    });
    const plans = await billingService.listActivePlans(
      audience,
      resolved.currency.code
    );
    sendSuccess(res, "Membership plans retrieved", plans);
  } catch (error) {
    next(error);
  }
};

export const getBillingCurrencyPreference = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const [currencies, resolved] = await Promise.all([
      currencyService.listActiveCurrencies(),
      currencyService.resolveCurrencyForRequest({
        userId: user.id,
        headers: req.headers,
      }),
    ]);
    sendSuccess(res, "Currency preference retrieved", {
      currencies,
      activeCurrency: resolved.currency,
      source: resolved.source,
      detectedCountry: resolved.detectedCountry,
    });
  } catch (error) {
    next(error);
  }
};

export const updateBillingCurrencyPreference = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const saved = await currencyService.setUserPreferredCurrency(
      user.id,
      req.body?.currencyCode
    );
    sendSuccess(res, "Preferred currency updated", saved);
  } catch (error) {
    next(error);
  }
};

export const getMySubscription = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const data = await billingService.getMySubscriptionAndEntitlements(
      user.id
    );
    sendSuccess(res, "Subscription details retrieved", data);
  } catch (error) {
    next(error);
  }
};

export const listMyPayments = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const payments = await billingService.listMyPayments(user.id);
    sendSuccess(res, "Payment history retrieved", payments);
  } catch (error) {
    next(error);
  }
};

export const activateFreePlan = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const result = await billingService.activateFreeTestingPlan(user.id, req.body);
    sendSuccess(res, "Free membership activated successfully", result, 201);
  } catch (error) {
    next(error);
  }
};

export const testCheckout = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const user = getAuthUser(req);
    const result = await billingService.testCheckout(user.id, req.body);
    sendSuccess(
      res,
      "Test membership payment confirmed and subscription activated",
      result,
      201
    );
  } catch (error) {
    next(error);
  }
};

