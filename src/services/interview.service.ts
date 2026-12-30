import { prisma } from "../config/database";
import type { Prisma } from "../generated/prisma/client";
import { AppError } from "../utils/AppError";
import {
  cancelInterviewSchema,
  completeInterviewSchema,
  createInterviewSchema,
  interviewQuerySchema,
  rescheduleInterviewSchema,
  respondInterviewSchema,
} from "../validators/interview.validator";
import { createNotification } from "./notification.service";

async function getEmployerOrFail(userId: string) {
  const employer = await prisma.employerProfile.findUnique({
    where: { userId },
    select: { id: true, organizationName: true },
  });

  if (!employer) {
    throw new AppError("Employer profile not found", 404);
  }

  return employer;
}

async function getJobSeekerOrFail(userId: string) {
  const jobSeeker = await prisma.jobSeekerProfile.findUnique({
    where: { userId },
    select: { id: true },
  });

  if (!jobSeeker) {
    throw new AppError("Job seeker profile not found", 404);
  }

  return jobSeeker;
}

/**
 * Concurrency-safe time-window overlap check inside an active transaction.
 * Uses FOR UPDATE row locking on candidate/employer active interviews in a ±4h window
 * to prevent double-booking under concurrent requests.
 */
async function assertNoSchedulingConflict(
  tx: Prisma.TransactionClient,
  params: {
    employerId: string;
    jobSeekerId: string;
    scheduledAt: Date;
    durationMinutes: number;
    excludeInterviewId?: string;
  }
) {
  const newStartMs = params.scheduledAt.getTime();
  const newEndMs = newStartMs + params.durationMinutes * 60_000;
  const windowStart = new Date(newStartMs - 240 * 60_000);
  const windowEnd = new Date(newEndMs);

  // Lock parent employer and job seeker rows in deterministic order to serialize concurrent scheduling on TiDB
  await tx.$queryRaw`
    SELECT id FROM employer_profiles WHERE id = ${params.employerId} FOR UPDATE
  `;
  await tx.$queryRaw`
    SELECT id FROM job_seeker_profiles WHERE id = ${params.jobSeekerId} FOR UPDATE
  `;

  const candidates = await tx.$queryRaw<
    Array<{
      id: string;
      employer_id: string;
      job_seeker_id: string;
      scheduled_at: Date;
      duration_minutes: number;
    }>
  >`
    SELECT id, employer_id, job_seeker_id, scheduled_at, duration_minutes
    FROM interviews
    WHERE status IN ('SCHEDULED', 'RESCHEDULED')
      AND (employer_id = ${params.employerId} OR job_seeker_id = ${params.jobSeekerId})
      AND scheduled_at >= ${windowStart}
      AND scheduled_at < ${windowEnd}
    FOR UPDATE
  `;

  for (const row of candidates) {
    if (params.excludeInterviewId && row.id === params.excludeInterviewId) {
      continue;
    }
    const existingStartMs = new Date(row.scheduled_at).getTime();
    const existingEndMs = existingStartMs + row.duration_minutes * 60_000;

    if (existingStartMs < newEndMs && existingEndMs > newStartMs) {
      const party =
        row.job_seeker_id === params.jobSeekerId
          ? "the candidate"
          : "your organization";
      throw new AppError(
        `Scheduling conflict: ${party} already has an interview overlapping this time slot.`,
        409
      );
    }
  }
}

export const interviewService = {
  async listInterviews(userId: string, query: unknown) {
    const { scope, status, candidateResponse, jobId, page, limit } =
      interviewQuerySchema.parse(query);
    const employer = await getEmployerOrFail(userId);
    const now = new Date();

    const where: Prisma.InterviewWhereInput = {
      employerId: employer.id,
      ...(status ? { status } : {}),
      ...(candidateResponse ? { candidateResponse } : {}),
      ...(jobId ? { application: { jobId } } : {}),
      ...(scope === "UPCOMING"
        ? {
            scheduledAt: { gte: now },
            status: { in: ["SCHEDULED", "RESCHEDULED"] },
          }
        : scope === "HISTORY"
          ? {
              OR: [
                { scheduledAt: { lt: now } },
                { status: { in: ["COMPLETED", "CANCELLED"] } },
              ],
            }
          : {}),
    };

    const [items, total] = await Promise.all([
      prisma.interview.findMany({
        where,
        orderBy: {
          scheduledAt: scope === "HISTORY" ? "desc" : "asc",
        },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          application: {
            select: {
              id: true,
              status: true,
              job: {
                select: {
                  id: true,
                  title: true,
                  specialty: true,
                },
              },
            },
          },
          jobSeeker: {
            select: {
              id: true,
              designation: true,
              user: {
                select: {
                  fullName: true,
                  email: true,
                  phone: true,
                },
              },
            },
          },
        },
      }),
      prisma.interview.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        applicationId: item.applicationId,
        applicationStatus: item.application.status,
        jobId: item.application.job.id,
        jobTitle: item.application.job.title,
        jobSpecialty: item.application.job.specialty,
        candidateId: item.jobSeeker.id,
        candidateName: item.jobSeeker.user.fullName,
        candidateEmail: item.jobSeeker.user.email,
        candidatePhone: item.jobSeeker.user.phone ?? "",
        candidateDesignation: item.jobSeeker.designation ?? "",
        mode: item.mode,
        scheduledAt: item.scheduledAt.toISOString(),
        durationMinutes: item.durationMinutes,
        roundNumber: item.roundNumber,
        roundName: item.roundName ?? `Round ${item.roundNumber}`,
        interviewerName: item.interviewerName ?? "",
        interviewerRole: item.interviewerRole ?? "",
        location: item.location ?? "",
        meetingLink: item.meetingLink ?? "",
        contactPhone: item.contactPhone ?? "",
        instructions: item.instructions ?? "",
        status: item.status,
        cancelReason: item.cancelReason ?? "",
        candidateResponse: item.candidateResponse,
        candidateResponseNote: item.candidateResponseNote ?? "",
        requestedRescheduleAt: item.requestedRescheduleAt?.toISOString() ?? null,
        employerFeedback: item.employerFeedback ?? "",
        outcome: item.outcome ?? null,
        reminderSentAt: item.reminderSentAt?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  },

  async scheduleInterview(userId: string, body: unknown) {
    const payload = createInterviewSchema.parse(body);
    const employer = await getEmployerOrFail(userId);
    const scheduledDate = new Date(payload.scheduledAt);

    const created = await prisma.$transaction(async (tx) => {
      const app = await tx.jobApplication.findFirst({
        where: {
          id: payload.applicationId,
          job: { employerId: employer.id },
        },
        include: {
          job: { select: { title: true } },
          jobSeeker: { select: { id: true, userId: true } },
          interviews: {
            orderBy: { roundNumber: "asc" },
            select: {
              id: true,
              roundNumber: true,
              status: true,
              outcome: true,
            },
          },
        },
      });

      if (!app) {
        throw new AppError("Application not found", 404);
      }

      if (["REJECTED", "WITHDRAWN", "SELECTED"].includes(app.status)) {
        throw new AppError(
          "Cannot schedule an interview for this application status",
          400
        );
      }

      // Duplicate active round check
      const duplicateActiveRound = app.interviews.find(
        (i) => i.roundNumber === payload.roundNumber && i.status !== "CANCELLED"
      );
      if (duplicateActiveRound) {
        throw new AppError(
          `Round ${payload.roundNumber} is already scheduled or completed for this application.`,
          409
        );
      }

      // Round progression rules
      if (payload.roundNumber === 1) {
        const hadCancelledRound1 = app.interviews.some(
          (i) => i.roundNumber === 1 && i.status === "CANCELLED"
        );
        const allowedForRound1 = hadCancelledRound1
          ? ["SHORTLISTED", "INTERVIEW_SCHEDULED"]
          : ["SHORTLISTED"];
        if (!allowedForRound1.includes(app.status)) {
          throw new AppError(
            "Round 1 interviews can only be scheduled for SHORTLISTED candidates.",
            400
          );
        }
      } else {
        const prevRound = app.interviews.find(
          (i) =>
            i.roundNumber === payload.roundNumber - 1 &&
            i.status === "COMPLETED"
        );
        if (!prevRound) {
          throw new AppError(
            `Round ${payload.roundNumber - 1} must be completed before scheduling Round ${payload.roundNumber}.`,
            400
          );
        }
        if (prevRound.outcome !== "PROCEED") {
          throw new AppError(
            `Round ${payload.roundNumber} can only be scheduled when Round ${payload.roundNumber - 1} has a PROCEED outcome.`,
            400
          );
        }
      }

      await assertNoSchedulingConflict(tx, {
        employerId: employer.id,
        jobSeekerId: app.jobSeeker.id,
        scheduledAt: scheduledDate,
        durationMinutes: payload.durationMinutes,
      });

      const interview = await tx.interview.create({
        data: {
          applicationId: app.id,
          employerId: employer.id,
          jobSeekerId: app.jobSeeker.id,
          mode: payload.mode,
          scheduledAt: scheduledDate,
          durationMinutes: payload.durationMinutes,
          roundNumber: payload.roundNumber,
          roundName: payload.roundName || `Round ${payload.roundNumber}`,
          interviewerName: payload.interviewerName || null,
          interviewerRole: payload.interviewerRole || null,
          location: payload.location || null,
          meetingLink: payload.meetingLink || null,
          contactPhone: payload.contactPhone || null,
          instructions: payload.instructions || null,
          status: "SCHEDULED",
          candidateResponse: "PENDING",
        },
      });

      if (app.status !== "INTERVIEW_SCHEDULED") {
        await tx.jobApplication.update({
          where: { id: app.id },
          data: { status: "INTERVIEW_SCHEDULED" },
        });

        await tx.jobApplicationStatusHistory.create({
          data: {
            applicationId: app.id,
            status: "INTERVIEW_SCHEDULED",
            note: `Round ${payload.roundNumber} interview scheduled (${payload.mode.replaceAll("_", " ")})`,
            changedByUserId: userId,
          },
        });
      }

      await createNotification(tx, {
        userId: app.jobSeeker.userId,
        type: "INTERVIEW_SCHEDULED",
        title: `Interview Scheduled (Round ${payload.roundNumber})`,
        message: `${employer.organizationName} scheduled ${payload.roundName || `Round ${payload.roundNumber}`} for ${app.job.title}. Please review and confirm.`,
        link: "/job-seeker/interviews",
        entityType: "Interview",
        entityId: interview.id,
      });

      return interview;
    });

    return created;
  },

  async rescheduleInterview(
    userId: string,
    interviewId: string,
    body: unknown
  ) {
    const payload = rescheduleInterviewSchema.parse(body);
    const employer = await getEmployerOrFail(userId);

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.interview.findFirst({
        where: { id: interviewId, employerId: employer.id },
        include: {
          application: { include: { job: { select: { title: true } } } },
          jobSeeker: { select: { id: true, userId: true } },
        },
      });

      if (!existing) {
        throw new AppError("Interview not found", 404);
      }

      if (["COMPLETED", "CANCELLED"].includes(existing.status)) {
        throw new AppError(
          "Cannot modify a completed or cancelled interview",
          400
        );
      }

      const nextMode = payload.mode ?? existing.mode;
      const nextScheduledAt = payload.scheduledAt
        ? new Date(payload.scheduledAt)
        : existing.scheduledAt;
      const nextDuration =
        payload.durationMinutes ?? existing.durationMinutes;
      const nextLocation =
        payload.location !== undefined ? payload.location : existing.location;
      const nextLink =
        payload.meetingLink !== undefined
          ? payload.meetingLink
          : existing.meetingLink;
      const nextPhone =
        payload.contactPhone !== undefined
          ? payload.contactPhone
          : existing.contactPhone;

      if (nextMode === "ONLINE") {
        if (!nextLink?.trim()) {
          throw new AppError(
            "Meeting link is required for online interviews",
            400
          );
        }
        if (!/^https?:\/\/.+/i.test(nextLink.trim())) {
          throw new AppError(
            "Meeting link must start with http:// or https://",
            400
          );
        }
      }
      if (nextMode === "IN_PERSON" && !nextLocation?.trim()) {
        throw new AppError(
          "Location is required for in-person interviews",
          400
        );
      }
      if (nextMode === "TELEPHONE" && !nextPhone?.trim()) {
        throw new AppError(
          "Contact phone number is required for telephone interviews",
          400
        );
      }

      await assertNoSchedulingConflict(tx, {
        employerId: employer.id,
        jobSeekerId: existing.jobSeeker.id,
        scheduledAt: nextScheduledAt,
        durationMinutes: nextDuration,
        excludeInterviewId: existing.id,
      });

      const scheduleChanged =
        Boolean(payload.scheduledAt) ||
        Boolean(payload.mode && payload.mode !== existing.mode) ||
        Boolean(
          payload.durationMinutes &&
            payload.durationMinutes !== existing.durationMinutes
        );

      const interview = await tx.interview.update({
        where: { id: existing.id },
        data: {
          mode: nextMode,
          scheduledAt: nextScheduledAt,
          durationMinutes: nextDuration,
          ...(payload.scheduledAt ? { status: "RESCHEDULED" } : {}),
          ...(payload.roundName !== undefined
            ? { roundName: payload.roundName || null }
            : {}),
          ...(payload.interviewerName !== undefined
            ? { interviewerName: payload.interviewerName || null }
            : {}),
          ...(payload.interviewerRole !== undefined
            ? { interviewerRole: payload.interviewerRole || null }
            : {}),
          location: nextLocation || null,
          meetingLink: nextLink || null,
          contactPhone: nextPhone || null,
          ...(payload.instructions !== undefined
            ? { instructions: payload.instructions || null }
            : {}),
          ...(scheduleChanged
            ? {
                candidateResponse: "PENDING",
                candidateResponseNote: null,
                requestedRescheduleAt: null,
                reminderSentAt: null,
                reminder24hSentAt: null,
                reminder30mSentAt: null,
              }
            : {}),
        },
      });

      await createNotification(tx, {
        userId: existing.jobSeeker.userId,
        type: "INTERVIEW_UPDATED",
        title: "Interview Rescheduled — Confirmation Required",
        message: `${employer.organizationName} updated Round ${existing.roundNumber} for ${existing.application.job.title}. Please reconfirm your availability.`,
        link: "/job-seeker/interviews",
        entityType: "Interview",
        entityId: interview.id,
      });

      return interview;
    });

    return updated;
  },

  async completeInterview(userId: string, interviewId: string, body: unknown) {
    const payload = completeInterviewSchema.parse(body ?? {});
    const employer = await getEmployerOrFail(userId);
    const existing = await prisma.interview.findFirst({
      where: { id: interviewId, employerId: employer.id },
    });
    if (!existing) throw new AppError("Interview not found", 404);
    if (existing.status === "CANCELLED") {
      throw new AppError("Cancelled interview cannot be completed", 400);
    }

    return prisma.interview.update({
      where: { id: existing.id },
      data: {
        status: "COMPLETED",
        ...(payload.employerFeedback !== undefined
          ? { employerFeedback: payload.employerFeedback || null }
          : {}),
        ...(payload.outcome !== undefined ? { outcome: payload.outcome } : {}),
      },
    });
  },

  async cancelInterview(userId: string, interviewId: string, body: unknown) {
    const { cancelReason } = cancelInterviewSchema.parse(body);
    const employer = await getEmployerOrFail(userId);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.interview.findFirst({
        where: { id: interviewId, employerId: employer.id },
        include: {
          application: { include: { job: { select: { title: true } } } },
          jobSeeker: { select: { userId: true } },
        },
      });

      if (!existing) throw new AppError("Interview not found", 404);
      if (existing.status === "COMPLETED") {
        throw new AppError("Completed interview cannot be cancelled", 400);
      }

      const cancelled = await tx.interview.update({
        where: { id: existing.id },
        data: {
          status: "CANCELLED",
          cancelReason: cancelReason || null,
        },
      });

      await createNotification(tx, {
        userId: existing.jobSeeker.userId,
        type: "INTERVIEW_UPDATED",
        title: "Interview Cancelled",
        message: `${employer.organizationName} cancelled Round ${existing.roundNumber} for ${existing.application.job.title}.`,
        link: "/job-seeker/interviews",
        entityType: "Interview",
        entityId: cancelled.id,
      });

      return cancelled;
    });
  },

  async sendManualReminder(userId: string, interviewId: string) {
    const employer = await getEmployerOrFail(userId);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.interview.findFirst({
        where: { id: interviewId, employerId: employer.id },
        include: {
          application: { include: { job: { select: { title: true } } } },
          jobSeeker: { select: { userId: true } },
        },
      });

      if (!existing) throw new AppError("Interview not found", 404);
      if (!["SCHEDULED", "RESCHEDULED"].includes(existing.status)) {
        throw new AppError(
          "Reminders can only be sent for active scheduled interviews",
          400
        );
      }
      if (existing.candidateResponse === "DECLINED") {
        throw new AppError(
          "Cannot send a reminder for an interview declined by the candidate",
          400
        );
      }

      const updated = await tx.interview.update({
        where: { id: existing.id },
        data: { reminderSentAt: new Date() },
      });

      await createNotification(tx, {
        userId: existing.jobSeeker.userId,
        type: "INTERVIEW_UPDATED",
        title: "Interview Reminder",
        message: `Reminder: ${employer.organizationName} Round ${existing.roundNumber} for ${existing.application.job.title} is scheduled for ${existing.scheduledAt.toLocaleString("en-IN")}.`,
        link: "/job-seeker/interviews",
        entityType: "Interview",
        entityId: existing.id,
      });

      return updated;
    });
  },

  async dispatchAutomatedInterviewReminders(): Promise<number> {
    const now = new Date();
    const in30Min = new Date(now.getTime() + 30 * 60_000);
    const in24Hours = new Date(now.getTime() + 24 * 60 * 60_000);

    const [due24h, due30m] = await Promise.all([
      prisma.interview.findMany({
        where: {
          status: { in: ["SCHEDULED", "RESCHEDULED"] },
          candidateResponse: { not: "DECLINED" },
          scheduledAt: { gt: in30Min, lte: in24Hours },
          reminder24hSentAt: null,
        },
        include: {
          employer: {
            select: {
              organizationName: true,
              userId: true,
              user: { select: { notificationPref: { select: { interviewAlerts: true } } } },
            },
          },
          jobSeeker: {
            select: {
              userId: true,
              user: { select: { notificationPref: { select: { interviewAlerts: true } } } },
            },
          },
          application: { include: { job: { select: { title: true } } } },
        },
        take: 50,
      }),
      prisma.interview.findMany({
        where: {
          status: { in: ["SCHEDULED", "RESCHEDULED"] },
          candidateResponse: { not: "DECLINED" },
          scheduledAt: { gt: now, lte: in30Min },
          reminder30mSentAt: null,
        },
        include: {
          employer: {
            select: {
              organizationName: true,
              userId: true,
              user: { select: { notificationPref: { select: { interviewAlerts: true } } } },
            },
          },
          jobSeeker: {
            select: {
              userId: true,
              user: { select: { notificationPref: { select: { interviewAlerts: true } } } },
            },
          },
          application: { include: { job: { select: { title: true } } } },
        },
        take: 50,
      }),
    ]);

    let sentCount = 0;

    for (const item of due24h) {
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.interview.updateMany({
          where: {
            id: item.id,
            reminder24hSentAt: null,
            status: { in: ["SCHEDULED", "RESCHEDULED"] },
            candidateResponse: { not: "DECLINED" },
          },
          data: { reminder24hSentAt: now },
        });
        if (claimed.count === 0) return;

        if (item.jobSeeker.user.notificationPref?.interviewAlerts !== false) {
          await createNotification(tx, {
            userId: item.jobSeeker.userId,
            type: "INTERVIEW_UPDATED",
            title: "24-Hour Interview Reminder",
            message: `Your Round ${item.roundNumber} interview with ${item.employer.organizationName} for ${item.application.job.title} is within 24 hours.`,
            link: "/job-seeker/interviews",
            entityType: "Interview",
            entityId: item.id,
          });
        }

        if (item.employer.user.notificationPref?.interviewAlerts !== false) {
          await createNotification(tx, {
            userId: item.employer.userId,
            type: "INTERVIEW_UPDATED",
            title: "24-Hour Interview Reminder",
            message: `Reminder: Round ${item.roundNumber} interview for ${item.application.job.title} is within 24 hours.`,
            link: "/employer/interviews",
            entityType: "Interview",
            entityId: item.id,
          });
        }

        sentCount += 1;
      });
    }

    for (const item of due30m) {
      await prisma.$transaction(async (tx) => {
        const claimed = await tx.interview.updateMany({
          where: {
            id: item.id,
            reminder30mSentAt: null,
            status: { in: ["SCHEDULED", "RESCHEDULED"] },
            candidateResponse: { not: "DECLINED" },
          },
          data: { reminder30mSentAt: now },
        });
        if (claimed.count === 0) return;

        if (item.jobSeeker.user.notificationPref?.interviewAlerts !== false) {
          await createNotification(tx, {
            userId: item.jobSeeker.userId,
            type: "INTERVIEW_UPDATED",
            title: "30-Minute Interview Reminder",
            message: `Starting soon: Your Round ${item.roundNumber} interview with ${item.employer.organizationName} for ${item.application.job.title} begins within 30 minutes.`,
            link: "/job-seeker/interviews",
            entityType: "Interview",
            entityId: item.id,
          });
        }

        if (item.employer.user.notificationPref?.interviewAlerts !== false) {
          await createNotification(tx, {
            userId: item.employer.userId,
            type: "INTERVIEW_UPDATED",
            title: "30-Minute Interview Reminder",
            message: `Starting soon: Round ${item.roundNumber} interview for ${item.application.job.title} begins within 30 minutes.`,
            link: "/employer/interviews",
            entityType: "Interview",
            entityId: item.id,
          });
        }

        sentCount += 1;
      });
    }

    return sentCount;
  },

  // ==========================================
  // JOB SEEKER MY INTERVIEWS
  // ==========================================

  async listJobSeekerInterviews(userId: string, query: unknown) {
    const { scope, status, page, limit } = interviewQuerySchema.parse(query);
    const jobSeeker = await getJobSeekerOrFail(userId);
    const now = new Date();

    const where: Prisma.InterviewWhereInput = {
      jobSeekerId: jobSeeker.id,
      ...(status ? { status } : {}),
      ...(scope === "UPCOMING"
        ? {
            scheduledAt: { gte: now },
            status: { in: ["SCHEDULED", "RESCHEDULED"] },
          }
        : scope === "HISTORY"
          ? {
              OR: [
                { scheduledAt: { lt: now } },
                { status: { in: ["COMPLETED", "CANCELLED"] } },
              ],
            }
          : {}),
    };

    const [items, total] = await Promise.all([
      prisma.interview.findMany({
        where,
        orderBy: {
          scheduledAt: scope === "HISTORY" ? "desc" : "asc",
        },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          employer: {
            select: {
              id: true,
              organizationName: true,
              logo: true,
              city: true,
              state: true,
            },
          },
          application: {
            select: {
              id: true,
              status: true,
              job: {
                select: {
                  id: true,
                  title: true,
                  specialty: true,
                },
              },
            },
          },
        },
      }),
      prisma.interview.count({ where }),
    ]);

    return {
      items: items.map((item) => ({
        id: item.id,
        applicationId: item.applicationId,
        applicationStatus: item.application.status,
        jobId: item.application.job.id,
        jobTitle: item.application.job.title,
        jobSpecialty: item.application.job.specialty,
        employerName: item.employer.organizationName,
        employerLogo: item.employer.logo ?? "",
        mode: item.mode,
        scheduledAt: item.scheduledAt.toISOString(),
        durationMinutes: item.durationMinutes,
        roundNumber: item.roundNumber,
        roundName: item.roundName ?? `Round ${item.roundNumber}`,
        interviewerName: item.interviewerName ?? "",
        interviewerRole: item.interviewerRole ?? "",
        location: item.location ?? "",
        meetingLink: item.meetingLink ?? "",
        contactPhone: item.contactPhone ?? "",
        instructions: item.instructions ?? "",
        status: item.status,
        cancelReason: item.cancelReason ?? "",
        candidateResponse: item.candidateResponse,
        candidateResponseNote: item.candidateResponseNote ?? "",
        requestedRescheduleAt: item.requestedRescheduleAt?.toISOString() ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  },

  async respondToInterview(userId: string, interviewId: string, body: unknown) {
    const payload = respondInterviewSchema.parse(body);
    const jobSeeker = await getJobSeekerOrFail(userId);

    return prisma.$transaction(async (tx) => {
      const existing = await tx.interview.findFirst({
        where: { id: interviewId, jobSeekerId: jobSeeker.id },
        include: {
          employer: { select: { userId: true, organizationName: true } },
          jobSeeker: { include: { user: { select: { fullName: true } } } },
          application: { include: { job: { select: { title: true } } } },
        },
      });

      if (!existing) {
        throw new AppError("Interview not found", 404);
      }

      if (!["SCHEDULED", "RESCHEDULED"].includes(existing.status)) {
        throw new AppError(
          "You can only respond to active scheduled or rescheduled interviews",
          400
        );
      }

      const updated = await tx.interview.update({
        where: { id: existing.id },
        data: {
          candidateResponse: payload.response,
          candidateResponseNote: payload.note || null,
          requestedRescheduleAt:
            payload.response === "RESCHEDULE_REQUESTED" &&
            payload.requestedRescheduleAt
              ? new Date(payload.requestedRescheduleAt)
              : null,
        },
      });

      const responseLabel =
        payload.response === "ACCEPTED"
          ? "accepted"
          : payload.response === "DECLINED"
            ? "declined"
            : "requested to reschedule";

      await createNotification(tx, {
        userId: existing.employer.userId,
        type: "INTERVIEW_UPDATED",
        title: `Candidate ${responseLabel} interview`,
        message: `${existing.jobSeeker.user.fullName} ${responseLabel} Round ${existing.roundNumber} for ${existing.application.job.title}.`,
        link: "/employer/interviews",
        entityType: "Interview",
        entityId: existing.id,
      });

      return {
        id: updated.id,
        candidateResponse: updated.candidateResponse,
        candidateResponseNote: updated.candidateResponseNote ?? "",
        requestedRescheduleAt:
          updated.requestedRescheduleAt?.toISOString() ?? null,
      };
    });
  },
};
