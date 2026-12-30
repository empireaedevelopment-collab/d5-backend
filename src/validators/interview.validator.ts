import { z } from "zod";

const futureDateString = z.string().refine(
  (v) => !Number.isNaN(Date.parse(v)) && Date.parse(v) > Date.now(),
  "Interview date and time must be in the future"
);

export const createInterviewSchema = z
  .object({
    applicationId: z.string().uuid("Valid application ID is required"),
    mode: z.enum(["ONLINE", "IN_PERSON", "TELEPHONE"]),
    scheduledAt: futureDateString,
    durationMinutes: z.coerce.number().int().min(10).max(240).default(30),
    roundNumber: z.coerce.number().int().min(1).max(10).default(1),
    roundName: z.string().trim().max(120).optional(),
    interviewerName: z.string().trim().max(150).optional(),
    interviewerRole: z.string().trim().max(150).optional(),
    location: z.string().trim().max(255).optional(),
    meetingLink: z.string().trim().max(500).optional(),
    contactPhone: z.string().trim().max(30).optional(),
    instructions: z.string().trim().max(2000).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === "ONLINE") {
      if (!data.meetingLink?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["meetingLink"],
          message: "Meeting link is required for online interviews",
        });
      } else if (!/^https?:\/\/.+/i.test(data.meetingLink.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["meetingLink"],
          message: "Meeting link must start with http:// or https://",
        });
      }
    }
    if (data.mode === "IN_PERSON" && !data.location?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["location"],
        message: "Interview location is required for in-person interviews",
      });
    }
    if (data.mode === "TELEPHONE" && !data.contactPhone?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contactPhone"],
        message: "Contact phone number is required for telephone interviews",
      });
    }
  });

export const rescheduleInterviewSchema = z.object({
  mode: z.enum(["ONLINE", "IN_PERSON", "TELEPHONE"]).optional(),
  scheduledAt: futureDateString.optional(),
  durationMinutes: z.coerce.number().int().min(10).max(240).optional(),
  roundName: z.string().trim().max(120).optional(),
  interviewerName: z.string().trim().max(150).optional(),
  interviewerRole: z.string().trim().max(150).optional(),
  location: z.string().trim().max(255).optional(),
  meetingLink: z.string().trim().max(500).optional(),
  contactPhone: z.string().trim().max(30).optional(),
  instructions: z.string().trim().max(2000).optional(),
});

export const completeInterviewSchema = z.object({
  employerFeedback: z.string().trim().max(2000).optional(),
  outcome: z.enum(["PROCEED", "HOLD", "REJECT", "SELECT"]).optional(),
});

export const cancelInterviewSchema = z.object({
  cancelReason: z.string().trim().max(1000).optional(),
});

export const respondInterviewSchema = z
  .object({
    response: z.enum(["ACCEPTED", "DECLINED", "RESCHEDULE_REQUESTED"]),
    note: z.string().trim().max(1000).optional(),
    requestedRescheduleAt: futureDateString.optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.response === "RESCHEDULE_REQUESTED" &&
      !data.requestedRescheduleAt
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["requestedRescheduleAt"],
        message: "Please suggest a preferred future date and time",
      });
    }
  });

export const interviewQuerySchema = z.object({
  scope: z.enum(["UPCOMING", "HISTORY", "ALL"]).default("ALL"),
  status: z
    .enum(["SCHEDULED", "RESCHEDULED", "COMPLETED", "CANCELLED"])
    .optional(),
  candidateResponse: z
    .enum(["PENDING", "ACCEPTED", "DECLINED", "RESCHEDULE_REQUESTED"])
    .optional(),
  jobId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
