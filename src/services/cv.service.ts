import crypto from "crypto";
import { prisma } from "../config/database";
import { env } from "../config/env";
import { Prisma, type CvTemplateKey } from "../generated/prisma/client";
import { AppError } from "../utils/AppError";
import { geminiCvService, type AiCvInput, type AiCvOutput } from "./geminiCv.service";
import { cvAtsService } from "./cvAts.service";
import { cvExportService } from "./cvExport.service";
import { resumeService } from "./resume.service";
import {
  aiGenerateCvSchema,
  cvDataSchema,
  importProfileCvSchema,
  saveToResumesSchema,
  updateCvSchema,
  type CvDataInput,
} from "../validators/cv.validator";

const DEFAULT_MAX_SAVED_CVS = 5;
const DEFAULT_DAILY_USER_LIMIT = 3;
const DEFAULT_DAILY_GLOBAL_LIMIT = 100;
const AI_GENERATION_LOCK_TIMEOUT_SECONDS = 120;

interface CvLimits {
  maxSaved: number;
  dailyUserLimit: number;
  dailyGlobalLimit: number;
}

function getTodayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function formatYearMonth(date: Date | null | undefined): string | null {
  if (!date) return null;
  return date.toISOString().slice(0, 7);
}

async function getCvLimits(): Promise<CvLimits> {
  const settings = await prisma.platformSetting.findMany({
    where: {
      key: {
        in: ["ai_cv_max_saved", "ai_cv_daily_user_limit", "ai_cv_daily_global_limit"],
      },
    },
    select: { key: true, value: true },
  });

  const map = new Map(settings.map((s) => [s.key, s.value]));

  return {
    maxSaved: parseBoundedInt(map.get("ai_cv_max_saved"), DEFAULT_MAX_SAVED_CVS, 1, 20),
    dailyUserLimit: parseBoundedInt(map.get("ai_cv_daily_user_limit"), DEFAULT_DAILY_USER_LIMIT, 1, 50),
    dailyGlobalLimit: parseBoundedInt(map.get("ai_cv_daily_global_limit"), DEFAULT_DAILY_GLOBAL_LIMIT, 1, 10000),
  };
}

async function getJobSeekerProfile(userId: string) {
  const profile = await prisma.jobSeekerProfile.findUnique({
    where: { userId },
    include: {
      user: {
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: true,
        },
      },
      education: { orderBy: [{ graduationYear: "desc" }, { createdAt: "desc" }] },
      workExperience: { orderBy: [{ currentlyWorking: "desc" }, { startDate: "desc" }] },
      skills: { orderBy: { createdAt: "asc" } },
      certifications: { orderBy: { createdAt: "asc" } },
      registrations: { orderBy: { createdAt: "asc" } },
      languages: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!profile) {
    throw new AppError("Job seeker profile not found", 404);
  }

  return profile;
}

function mapProfileToCvData(profile: Awaited<ReturnType<typeof getJobSeekerProfile>>): CvDataInput {
  const certifications = [
    ...profile.certifications.map((c) => ({
      name: c.name,
      issuer: c.issuingOrganization ?? null,
      year: c.issueDate ? c.issueDate.getUTCFullYear() : null,
      licenseNumber: null,
    })),
    ...profile.registrations.map((r) => ({
      name: r.councilName ? `Registered Professional (${r.councilName})` : "Professional Registration",
      issuer: r.councilName ?? null,
      year: null,
      licenseNumber: r.registrationNumber ?? null,
    })),
  ];

  return cvDataSchema.parse({
    contact: {
      fullName: profile.user.fullName,
      email: profile.user.email,
      phone: profile.user.phone ?? "",
      city: profile.city ?? "",
      state: profile.state ?? "",
      country: profile.country || "India",
      linkedinUrl: "",
    },
    headline: profile.designation ?? "",
    professionalSummary: profile.professionalSummary ?? "",
    workExperience: profile.workExperience.map((exp) => ({
      id: exp.id,
      organization: exp.organization,
      designation: exp.designation,
      startDate: formatYearMonth(exp.startDate) ?? "",
      endDate: exp.currentlyWorking ? null : formatYearMonth(exp.endDate),
      currentlyWorking: exp.currentlyWorking,
      responsibilities: exp.responsibilities ?? "",
    })),
    education: profile.education.map((edu) => ({
      id: edu.id,
      degree: edu.degree,
      institution: edu.institution,
      specialization: edu.specialization ?? null,
      graduationYear: edu.graduationYear ?? null,
    })),
    skills: profile.skills.map((skill) => ({
      name: skill.name,
      level: null,
    })),
    certifications,
    languages: profile.languages.map((lang) => ({
      language: lang.language,
      proficiency: lang.proficiency ?? null,
    })),
  });
}

async function resolveTargetJob(targetJobId: string | null | undefined) {
  if (!targetJobId) return null;
  const job = await prisma.job.findFirst({
    where: {
      id: targetJobId,
      status: "PUBLISHED",
    },
    select: {
      id: true,
      title: true,
      specialty: true,
      department: true,
      description: true,
      experienceMin: true,
      experienceMax: true,
      employer: {
        select: {
          organizationName: true,
        },
      },
    },
  });

  if (!job) {
    throw new AppError("Target job not found or is no longer published", 404);
  }

  return job;
}

async function reserveAiQuota(userId: string, limits: CvLimits): Promise<string> {
  const usageDate = getTodayUtcDate();

  return prisma.$transaction(async (tx) => {
    const newUsageId = crypto.randomUUID();
    await tx.$executeRaw`
      INSERT IGNORE INTO ai_cv_usages (id, user_id, usage_date, count, created_at, updated_at)
      VALUES (${newUsageId}, ${userId}, ${usageDate}, 0, NOW(3), NOW(3))
    `;

    await tx.$executeRaw`
      INSERT IGNORE INTO ai_cv_global_usages (usage_date, count, created_at, updated_at)
      VALUES (${usageDate}, 0, NOW(3), NOW(3))
    `;

    const userUpdateCount = await tx.$executeRaw`
      UPDATE ai_cv_usages
      SET count = count + 1,
          last_generated_at = NOW(3),
          updated_at = NOW(3)
      WHERE user_id = ${userId}
        AND usage_date = ${usageDate}
        AND count < ${limits.dailyUserLimit}
    `;

    if (Number(userUpdateCount) === 0) {
      throw new AppError(
        `Daily AI CV generation limit (${limits.dailyUserLimit} per day) reached. You can still edit your CV manually.`,
        429
      );
    }

    const globalUpdateCount = await tx.$executeRaw`
      UPDATE ai_cv_global_usages
      SET count = count + 1,
          updated_at = NOW(3)
      WHERE usage_date = ${usageDate}
        AND count < ${limits.dailyGlobalLimit}
    `;

    if (Number(globalUpdateCount) === 0) {
      throw new AppError(
        "Global daily AI CV generation capacity has been reached. Please try again tomorrow or edit your CV manually.",
        429
      );
    }

    return usageDate;
  });
}

async function refundUserQuotaOnly(userId: string, usageDate: string): Promise<void> {
  // Global Gemini quota is intentionally NOT refunded once a Gemini request
  // has been dispatched, protecting the shared global cap against repeated failures.
  await prisma.$executeRaw`
    UPDATE ai_cv_usages
    SET count = GREATEST(0, count - 1),
        updated_at = NOW(3)
    WHERE user_id = ${userId}
      AND usage_date = ${usageDate}
  `;
}

async function acquireDistributedCvLock(
  cvId: string,
  profileId: string
): Promise<Date> {
  const lockTimestamp = new Date();
  const staleCutoff = new Date(
    lockTimestamp.getTime() - AI_GENERATION_LOCK_TIMEOUT_SECONDS * 1000
  );

  const lockedRows = await prisma.$executeRaw`
    UPDATE generated_cvs
    SET ai_generation_locked_at = ${lockTimestamp}
    WHERE id = ${cvId}
      AND profile_id = ${profileId}
      AND (
        ai_generation_locked_at IS NULL
        OR ai_generation_locked_at < ${staleCutoff}
      )
  `;

  if (Number(lockedRows) === 0) {
    throw new AppError(
      "AI generation is already in progress for this CV. Please wait a moment.",
      409
    );
  }

  return lockTimestamp;
}

async function releaseDistributedCvLock(
  cvId: string,
  lockTimestamp: Date
): Promise<void> {
  await prisma.$executeRaw`
    UPDATE generated_cvs
    SET ai_generation_locked_at = NULL
    WHERE id = ${cvId}
      AND ai_generation_locked_at = ${lockTimestamp}
  `;
}

function validateGeneratedAgainstSource(
  generated: AiCvOutput,
  sourceCv: CvDataInput,
  section: "SUMMARY" | "EXPERIENCE" | "ALL",
  experienceYears: number,
  experienceIndex?: number
): {
  nextCvData: CvDataInput;
  aiSuggestions: {
    missingSkills: string[];
    suggestedKeywords: string[];
    lastSectionGenerated: string;
  };
} {
  const nextCvData: CvDataInput = structuredClone(sourceCv);

  // Check for fabricated years-of-experience claims against the profile
  const summaryText = generated.professionalSummary.trim();
  const yearClaims = Array.from(summaryText.matchAll(/\b(\d{1,2})\s*\+?\s*years?\s+(?:of\s+)?(?:clinical\s+|medical\s+|healthcare\s+|relevant\s+|total\s+)?experience\b/gi));
  for (const match of yearClaims) {
    const claimedYears = Number.parseInt(match[1], 10);
    if (Number.isFinite(claimedYears) && claimedYears > experienceYears + 1) {
      throw new AppError(
        "AI generated an unverified experience claim that did not match your profile. Your CV was not modified.",
        422
      );
    }
  }

  if (section === "SUMMARY" || section === "ALL") {
    if (summaryText.length >= 30) {
      nextCvData.professionalSummary = summaryText;
    }
  }

  if ((section === "EXPERIENCE" || section === "ALL") && sourceCv.workExperience.length > 0) {
    for (const item of generated.experienceDescriptions) {
      const idx = item.index;
      if (idx < 0 || idx >= nextCvData.workExperience.length) {
        continue;
      }
      if (experienceIndex !== undefined && idx !== experienceIndex) {
        continue;
      }
      const bullets = item.bullets
        .map((b: string) => b.trim())
        .filter((b: string) => b.length > 0)
        .slice(0, 6);
      if (bullets.length > 0) {
        nextCvData.workExperience[idx].responsibilities = bullets.map((b: string) => `• ${b}`).join("\n");
      }
    }
  }

  const normalizedSourceSkills = new Set(
    sourceCv.skills.map((s) => s.name.trim().toLowerCase())
  );

  return {
    nextCvData,
    aiSuggestions: {
      missingSkills: generated.missingSkills.filter(
        (s) => !normalizedSourceSkills.has(s.trim().toLowerCase())
      ),
      suggestedKeywords: generated.suggestedKeywords,
      lastSectionGenerated: section,
    },
  };
}

export const cvService = {
  async listMyCvs(userId: string) {
    const profile = await prisma.jobSeekerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!profile) {
      throw new AppError("Job seeker profile not found", 404);
    }

    const usageDate = getTodayUtcDate();
    const [cvs, limits, userUsage] = await Promise.all([
      prisma.generatedCv.findMany({
        where: { profileId: profile.id },
        orderBy: { updatedAt: "desc" },
        include: {
          targetJob: {
            select: {
              id: true,
              title: true,
              specialty: true,
              employer: { select: { organizationName: true } },
            },
          },
        },
      }),
      getCvLimits(),
      prisma.aiCvUsage.findUnique({
        where: { userId_usageDate: { userId, usageDate } },
        select: { count: true, lastGeneratedAt: true },
      }),
    ]);

    const usedToday = userUsage?.count ?? 0;

    return {
      cvs,
      meta: {
        savedCount: cvs.length,
        maxSaved: limits.maxSaved,
        aiEnabled: env.AI_CV_REAL_USERS_ENABLED,
        dailyUserLimit: limits.dailyUserLimit,
        usedToday,
        remainingToday: Math.max(0, limits.dailyUserLimit - usedToday),
        lastGeneratedAt: userUsage?.lastGeneratedAt ?? null,
      },
    };
  },

  async importProfileAndCreateDraft(userId: string, rawBody: unknown) {
    const parsed = importProfileCvSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid CV import request",
        400
      );
    }

    const [profile, limits, targetJob] = await Promise.all([
      getJobSeekerProfile(userId),
      getCvLimits(),
      resolveTargetJob(parsed.data.targetJobId),
    ]);

    const cvData = mapProfileToCvData(profile);
    const defaultTitle =
      parsed.data.title ||
      (targetJob ? `${targetJob.title} CV` : `${profile.specialty || profile.user.fullName} CV`);

    const created = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM job_seeker_profiles WHERE id = ${profile.id} FOR UPDATE
      `;

      const countRows = await tx.$queryRaw<Array<{ cnt: bigint | number }>>`
        SELECT COUNT(*) AS cnt
        FROM generated_cvs
        WHERE profile_id = ${profile.id}
        FOR UPDATE
      `;
      const existingCount = Number(countRows[0]?.cnt ?? 0);

      if (existingCount >= limits.maxSaved) {
        throw new AppError(
          `Maximum of ${limits.maxSaved} saved CVs reached. Please delete an existing CV before creating a new one.`,
          400
        );
      }

      return tx.generatedCv.create({
        data: {
          profileId: profile.id,
          title: defaultTitle.slice(0, 160),
          templateKey: parsed.data.templateKey as CvTemplateKey,
          targetRole: parsed.data.targetRole ?? targetJob?.title ?? profile.designation ?? null,
          targetJobId: targetJob?.id ?? null,
          cvData: cvData as unknown as Prisma.InputJsonValue,
        },
        include: {
          targetJob: {
            select: {
              id: true,
              title: true,
              specialty: true,
              employer: { select: { organizationName: true } },
            },
          },
        },
      });
    });

    return created;
  },

  async getCvById(userId: string, cvId: string) {
    const profile = await prisma.jobSeekerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!profile) {
      throw new AppError("Job seeker profile not found", 404);
    }

    const cv = await prisma.generatedCv.findFirst({
      where: { id: cvId, profileId: profile.id },
      include: {
        targetJob: {
          select: {
            id: true,
            title: true,
            specialty: true,
            employer: { select: { organizationName: true } },
          },
        },
      },
    });

    if (!cv) {
      throw new AppError("CV not found", 404);
    }

    return cv;
  },

  async updateCv(userId: string, cvId: string, rawBody: unknown) {
    const parsed = updateCvSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AppError(parsed.error.issues[0]?.message || "Validation failed", 400);
    }

    const existing = await this.getCvById(userId, cvId);

    if (parsed.data.targetJobId !== undefined && parsed.data.targetJobId !== null) {
      await resolveTargetJob(parsed.data.targetJobId);
    }

    const shouldInvalidateAts =
      parsed.data.cvData !== undefined ||
      parsed.data.targetJobId !== undefined ||
      parsed.data.targetRole !== undefined;

    if (
      parsed.data.expectedVersion !== undefined &&
      existing.version !== parsed.data.expectedVersion
    ) {
      throw new AppError(
        "This CV was modified in another session. Please refresh before saving.",
        409
      );
    }

    const updated = await prisma.generatedCv.updateMany({
      where: {
        id: existing.id,
        profileId: existing.profileId,
        ...(parsed.data.expectedVersion !== undefined
          ? { version: parsed.data.expectedVersion }
          : {}),
      },
      data: {
        ...(parsed.data.title !== undefined ? { title: parsed.data.title } : {}),
        ...(parsed.data.templateKey !== undefined
          ? { templateKey: parsed.data.templateKey as CvTemplateKey }
          : {}),
        ...(parsed.data.targetRole !== undefined ? { targetRole: parsed.data.targetRole } : {}),
        ...(parsed.data.targetJobId !== undefined ? { targetJobId: parsed.data.targetJobId } : {}),
        ...(parsed.data.cvData !== undefined
          ? { cvData: parsed.data.cvData as unknown as Prisma.InputJsonValue }
          : {}),
        ...(shouldInvalidateAts
          ? {
              atsScore: null,
              jobMatchScore: null,
              atsReport: Prisma.DbNull,
            }
          : {}),
        version: { increment: 1 },
      },
    });

    if (updated.count === 0) {
      throw new AppError(
        "This CV was modified concurrently. Please refresh and try again.",
        409
      );
    }

    return this.getCvById(userId, existing.id);
  },

  async duplicateCv(userId: string, cvId: string) {
    const [existing, limits] = await Promise.all([
      this.getCvById(userId, cvId),
      getCvLimits(),
    ]);

    const copyTitle = `${existing.title} (Copy)`.slice(0, 160);

    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM job_seeker_profiles WHERE id = ${existing.profileId} FOR UPDATE
      `;

      const countRows = await tx.$queryRaw<Array<{ cnt: bigint | number }>>`
        SELECT COUNT(*) AS cnt
        FROM generated_cvs
        WHERE profile_id = ${existing.profileId}
        FOR UPDATE
      `;
      const existingCount = Number(countRows[0]?.cnt ?? 0);

      if (existingCount >= limits.maxSaved) {
        throw new AppError(
          `Maximum of ${limits.maxSaved} saved CVs reached. Please delete an existing CV before duplicating.`,
          400
        );
      }

      return tx.generatedCv.create({
        data: {
          profileId: existing.profileId,
          title: copyTitle,
          templateKey: existing.templateKey,
          targetRole: existing.targetRole,
          targetJobId: existing.targetJobId,
          cvData: existing.cvData as Prisma.InputJsonValue,
          aiSuggestions:
            existing.aiSuggestions === null
              ? Prisma.DbNull
              : (existing.aiSuggestions as Prisma.InputJsonValue),
        },
        include: {
          targetJob: {
            select: {
              id: true,
              title: true,
              specialty: true,
              employer: { select: { organizationName: true } },
            },
          },
        },
      });
    });
  },

  async deleteCv(userId: string, cvId: string) {
    const existing = await this.getCvById(userId, cvId);
    await prisma.generatedCv.delete({
      where: { id: existing.id },
    });
  },

  async generateAiContent(userId: string, cvId: string, rawBody: unknown) {
    const parsed = aiGenerateCvSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid AI generation request",
        400
      );
    }

    if (!env.AI_CV_REAL_USERS_ENABLED) {
      throw new AppError(
        "AI CV generation is currently disabled while safety and data-usage checks are being completed. You can still edit your CV manually.",
        503
      );
    }

    const [existing, profile, limits] = await Promise.all([
      this.getCvById(userId, cvId),
      getJobSeekerProfile(userId),
      getCvLimits(),
    ]);

    const lockTimestamp = await acquireDistributedCvLock(existing.id, profile.id);

    let reservedUsageDate: string | null = null;

    try {
      const initialVersion = existing.version;
      const sourceCv = cvDataSchema.parse(existing.cvData);
      const effectiveTargetJobId =
        parsed.data.targetJobId !== undefined ? parsed.data.targetJobId : existing.targetJobId;
      const targetJob = await resolveTargetJob(effectiveTargetJobId);

      if (
        parsed.data.experienceIndex !== undefined &&
        parsed.data.experienceIndex >= sourceCv.workExperience.length
      ) {
        throw new AppError("Selected work experience entry does not exist in this CV", 400);
      }

      const aiInput: AiCvInput = {
        isFictionalTest: false,
        candidateLevel:
          profile.experienceYears > 0 || sourceCv.workExperience.length > 0
            ? "EXPERIENCED"
            : "FRESHER",
        designation:
          parsed.data.targetRole ??
          targetJob?.title ??
          existing.targetRole ??
          sourceCv.headline ??
          profile.designation ??
          "",
        specialty: profile.specialty ?? "",
        experienceYears: profile.experienceYears ?? 0,
        existingSummary: sourceCv.professionalSummary ?? "",
        education: sourceCv.education.map((edu) => ({
          degree: edu.degree,
          institution: edu.institution,
          specialization: edu.specialization ?? undefined,
          graduationYear: edu.graduationYear ?? new Date().getUTCFullYear(),
        })),
        workExperience: sourceCv.workExperience.map((exp) => ({
          designation: exp.designation,
          organization: exp.organization,
          durationLabel: exp.currentlyWorking
            ? `${exp.startDate} - Present`
            : `${exp.startDate} - ${exp.endDate || "Present"}`,
          responsibilities: exp.responsibilities || "",
        })),
        skills: sourceCv.skills.map((s) => s.name),
        certifications: sourceCv.certifications.map((c) => c.name),
        targetJob: targetJob
          ? {
              title: targetJob.title,
              specialty: targetJob.specialty ?? "",
              description: targetJob.description,
              requiredSkills: [],
            }
          : undefined,
      };

      reservedUsageDate = await reserveAiQuota(userId, limits);

      let result: { model: string; data: AiCvOutput };
      try {
        result = await geminiCvService.generateCvContent(aiInput);
      } catch (err) {
        if (reservedUsageDate) {
          await refundUserQuotaOnly(userId, reservedUsageDate).catch(() => {});
          reservedUsageDate = null;
        }
        throw err;
      }

      const { nextCvData, aiSuggestions } = validateGeneratedAgainstSource(
        result.data,
        sourceCv,
        parsed.data.section,
        profile.experienceYears ?? 0,
        parsed.data.experienceIndex
      );

      // Optimistic concurrency check: never overwrite concurrent manual edits
      const updated = await prisma.generatedCv.updateMany({
        where: {
          id: existing.id,
          profileId: profile.id,
          version: initialVersion,
        },
        data: {
          targetRole:
            parsed.data.targetRole !== undefined
              ? parsed.data.targetRole
              : existing.targetRole,
          targetJobId:
            parsed.data.targetJobId !== undefined
              ? parsed.data.targetJobId
              : existing.targetJobId,
          cvData: nextCvData as unknown as Prisma.InputJsonValue,
          aiSuggestions: aiSuggestions as unknown as Prisma.InputJsonValue,
          lastAiModel: result.model,
          lastAiGeneratedAt: new Date(),
          aiGenerationLockedAt: null,
          atsScore: null,
          jobMatchScore: null,
          atsReport: Prisma.DbNull,
          version: { increment: 1 },
        },
      });

      if (updated.count === 0) {
        throw new AppError(
          "This CV was modified while AI generation was in progress. Your manual edits were preserved — please review and try again.",
          409
        );
      }

      return this.getCvById(userId, existing.id);
    } finally {
      await releaseDistributedCvLock(existing.id, lockTimestamp).catch(() => {});
    }
  },

  async runAtsCheck(userId: string, cvId: string) {
    const [existing, profile] = await Promise.all([
      this.getCvById(userId, cvId),
      prisma.jobSeekerProfile.findUnique({
        where: { userId },
        select: { id: true, experienceYears: true },
      }),
    ]);

    if (!profile) {
      throw new AppError("Job seeker profile not found", 404);
    }

    const initialVersion = existing.version;
    const parsedCvData = cvDataSchema.parse(existing.cvData);

    const targetJob = existing.targetJobId
      ? await prisma.job.findFirst({
          where: { id: existing.targetJobId, status: "PUBLISHED" },
          select: {
            title: true,
            specialty: true,
            department: true,
            description: true,
          },
        })
      : null;

    const report = cvAtsService.evaluateCv({
      cvData: parsedCvData,
      templateKey: existing.templateKey,
      cvVersion: initialVersion,
      experienceYears: profile.experienceYears ?? 0,
      targetJob,
    });

    // Prevent stale ATS report from overwriting a newer CV version
    const updated = await prisma.generatedCv.updateMany({
      where: {
        id: existing.id,
        profileId: profile.id,
        version: initialVersion,
      },
      data: {
        atsScore: report.atsScore,
        jobMatchScore: report.jobMatchScore,
        atsReport: report as unknown as Prisma.InputJsonValue,
      },
    });

    if (updated.count === 0) {
      throw new AppError(
        "This CV was modified while the ATS check was running. Please re-run the ATS check.",
        409
      );
    }

    return report;
  },

  async exportPdf(userId: string, cvId: string) {
    const existing = await this.getCvById(userId, cvId);
    const parsedCvData = cvDataSchema.parse(existing.cvData);
    const buffer = await cvExportService.generatePdfBuffer({
      cvData: parsedCvData,
      templateKey: existing.templateKey,
      targetRole: existing.targetRole,
    });
    const safeBase = (existing.title || "d5-connect-cv")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "d5-connect-cv";
    return {
      buffer,
      fileName: `${safeBase}.pdf`,
    };
  },

  async exportDocx(userId: string, cvId: string) {
    const existing = await this.getCvById(userId, cvId);
    const parsedCvData = cvDataSchema.parse(existing.cvData);
    const buffer = await cvExportService.generateDocxBuffer({
      cvData: parsedCvData,
      templateKey: existing.templateKey,
      targetRole: existing.targetRole,
    });
    const safeBase = (existing.title || "d5-connect-cv")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "d5-connect-cv";
    return {
      buffer,
      fileName: `${safeBase}.docx`,
    };
  },

  async saveToResumes(userId: string, cvId: string, rawBody: unknown) {
    const parsed = saveToResumesSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new AppError(
        parsed.error.issues[0]?.message || "Invalid save-to-resumes request",
        400
      );
    }

    const existing = await this.getCvById(userId, cvId);
    const resumeName = (parsed.data.name || existing.title || "Generated CV").slice(0, 120);

    // Prevent duplicate consecutive saves with the same active resume name
    const duplicate = await prisma.resume.findFirst({
      where: {
        jobSeekerId: existing.profileId,
        isArchived: false,
        name: resumeName,
      },
      select: { id: true },
    });

    if (duplicate) {
      throw new AppError(
        `An active resume named "${resumeName}" already exists. Please enter a different name or manage your resumes in My Resume.`,
        409
      );
    }

    const { buffer, fileName } = await this.exportPdf(userId, cvId);

    const created = await resumeService.uploadResume(
      userId,
      { name: resumeName },
      {
        buffer,
        size: buffer.length,
        originalname: fileName,
        mimetype: "application/pdf",
      } as Express.Multer.File
    );

    if (parsed.data.setAsDefault && !created.isDefault) {
      return resumeService.setDefaultResume(userId, created.id);
    }

    return created;
  },
};
