import { z } from "zod";

export const cvTemplateKeySchema = z.enum([
  "ATS_CLASSIC",
  "ATS_CLINICAL",
  "ATS_FRESHER",
]);

export const cvContactSchema = z.object({
  fullName: z.string().trim().min(1, "Full name is required").max(160),
  email: z.string().trim().email("Valid email is required").max(160),
  phone: z.string().trim().max(40).optional().default(""),
  city: z.string().trim().max(100).optional().default(""),
  state: z.string().trim().max(100).optional().default(""),
  country: z.string().trim().max(100).optional().default("India"),
  linkedinUrl: z.string().trim().max(300).optional().default(""),
});

export const cvExperienceItemSchema = z.object({
  id: z.string().trim().max(64).optional(),
  organization: z.string().trim().min(1, "Organization is required").max(160),
  designation: z.string().trim().min(1, "Designation is required").max(160),
  startDate: z.string().trim().min(1, "Start date is required").max(40),
  endDate: z.string().trim().max(40).nullable().optional(),
  currentlyWorking: z.boolean().optional().default(false),
  responsibilities: z.string().trim().max(3000).optional().default(""),
});

export const cvEducationItemSchema = z.object({
  id: z.string().trim().max(64).optional(),
  degree: z.string().trim().min(1, "Degree is required").max(160),
  institution: z.string().trim().min(1, "Institution is required").max(200),
  specialization: z.string().trim().max(160).nullable().optional(),
  graduationYear: z.number().int().min(1950).max(2100).nullable().optional(),
});

export const cvSkillItemSchema = z.object({
  name: z.string().trim().min(1, "Skill name is required").max(120),
  level: z.string().trim().max(60).nullable().optional(),
});

export const cvCertificationItemSchema = z.object({
  name: z.string().trim().min(1, "Certification name is required").max(200),
  issuer: z.string().trim().max(160).nullable().optional(),
  year: z.number().int().min(1950).max(2100).nullable().optional(),
  licenseNumber: z.string().trim().max(120).nullable().optional(),
});

export const cvLanguageItemSchema = z.object({
  language: z.string().trim().min(1, "Language is required").max(80),
  proficiency: z.string().trim().max(60).nullable().optional(),
});

export const cvDataSchema = z.object({
  contact: cvContactSchema,
  headline: z.string().trim().max(180).optional().default(""),
  professionalSummary: z.string().trim().max(2500).optional().default(""),
  workExperience: z.array(cvExperienceItemSchema).max(20).default([]),
  education: z.array(cvEducationItemSchema).max(15).default([]),
  skills: z.array(cvSkillItemSchema).max(50).default([]),
  certifications: z.array(cvCertificationItemSchema).max(30).default([]),
  languages: z.array(cvLanguageItemSchema).max(20).default([]),
});

export const importProfileCvSchema = z
  .object({
    title: z.string().trim().min(2).max(160).optional(),
    templateKey: cvTemplateKeySchema.optional().default("ATS_CLASSIC"),
    targetRole: z.string().trim().max(160).nullable().optional(),
    targetJobId: z.string().uuid("Invalid target job ID").nullable().optional(),
  })
  .strict();

export const updateCvSchema = z
  .object({
    title: z.string().trim().min(2, "Title must be at least 2 characters").max(160).optional(),
    templateKey: cvTemplateKeySchema.optional(),
    targetRole: z.string().trim().max(160).nullable().optional(),
    targetJobId: z.string().uuid("Invalid target job ID").nullable().optional(),
    cvData: cvDataSchema.optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();

export const aiGenerateCvSchema = z
  .object({
    section: z.enum(["SUMMARY", "EXPERIENCE", "ALL"]).default("ALL"),
    targetRole: z.string().trim().max(160).nullable().optional(),
    targetJobId: z.string().uuid("Invalid target job ID").nullable().optional(),
    experienceIndex: z.number().int().min(0).max(19).optional(),
  })
  .strict();

export const saveToResumesSchema = z
  .object({
    name: z.string().trim().min(2, "Resume name must be at least 2 characters").max(120).optional(),
    setAsDefault: z.boolean().optional().default(false),
  })
  .strict();

export type CvDataInput = z.infer<typeof cvDataSchema>;
export type ImportProfileCvInput = z.infer<typeof importProfileCvSchema>;
export type UpdateCvInput = z.infer<typeof updateCvSchema>;
export type AiGenerateCvInput = z.infer<typeof aiGenerateCvSchema>;
export type SaveToResumesInput = z.infer<typeof saveToResumesSchema>;
