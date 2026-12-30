import type { CvTemplateKey } from "../generated/prisma/client";
import type { CvDataInput } from "../validators/cv.validator";

export interface AtsCheckItem {
  key: string;
  label: string;
  passed: boolean;
  score: number;
  maxScore: number;
  detail: string;
}

export interface AtsIssue {
  severity: "HIGH" | "MEDIUM" | "LOW";
  section: string;
  message: string;
}

export interface AtsReport {
  atsScore: number;
  jobMatchScore: number | null;
  isFresherMode: boolean;
  disclaimer: string;
  checks: AtsCheckItem[];
  issues: AtsIssue[];
  suggestions: string[];
  matchedKeywords: string[];
  missingRequirements: string[];
  checkedAt: string;
  cvVersion: number;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "your",
  "are", "was", "were", "been", "being", "into", "across", "within", "about",
  "all", "any", "can", "may", "must", "should", "our", "who", "whom", "whose",
  "which", "what", "when", "where", "why", "how", "role", "job", "work", "team",
  "candidate", "seeking", "looking", "required", "preferred", "minimum", "years",
  "year", "experience", "skills", "ability", "strong", "good", "excellent",
  "patient", "care", "hospital", "healthcare", "medical", "clinical",
]);

function parseComparableDate(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  const ym = /^(\d{4})-(\d{2})$/.exec(trimmed);
  if (ym) {
    const year = Number.parseInt(ym[1], 10);
    const month = Number.parseInt(ym[2], 10);
    if (month < 1 || month > 12) return null;
    return year * 100 + month;
  }
  const y = /^(\d{4})$/.exec(trimmed);
  if (y) {
    return Number.parseInt(y[1], 10) * 100 + 1;
  }
  return null;
}

function buildSearchableCvText(cvData: CvDataInput): string {
  const parts: string[] = [
    cvData.headline,
    cvData.professionalSummary,
    ...cvData.skills.map((s) => s.name),
    ...cvData.education.flatMap((e) => [e.degree, e.institution, e.specialization ?? ""]),
    ...cvData.workExperience.flatMap((w) => [w.designation, w.organization, w.responsibilities]),
    ...cvData.certifications.flatMap((c) => [c.name, c.issuer ?? ""]),
    ...cvData.languages.map((l) => l.language),
  ];
  return parts.join(" ").toLowerCase();
}

const MEDICAL_PHRASES = [
  "intensive care",
  "intensive care unit",
  "critical care",
  "emergency medicine",
  "emergency department",
  "infection control",
  "ventilator management",
  "hemodynamic monitoring",
  "medication administration",
  "basic life support",
  "advanced cardiac life support",
  "electronic health record",
  "electronic medical record",
  "clinical documentation",
  "vitals monitoring",
  "wound care",
  "trauma resuscitation",
  "sepsis protocols",
  "patient counseling",
  "patient triage",
];

const MEDICAL_SYNONYM_GROUPS: string[][] = [
  ["icu", "intensive care", "intensive care unit"],
  ["ccu", "coronary care", "critical care"],
  ["bls", "basic life support"],
  ["acls", "advanced cardiac life support"],
  ["ehr", "emr", "electronic health record", "electronic medical record"],
  ["er", "ed", "emergency department", "emergency room"],
  ["opd", "outpatient", "outpatient department"],
  ["ipd", "inpatient", "inpatient department"],
  ["rmo", "resident medical officer"],
  ["nicu", "neonatal intensive care"],
  ["picu", "pediatric intensive care"],
  ["ot", "operating theatre", "operation theater"],
];

function extractJobKeywords(job: {
  title: string;
  specialty: string | null;
  department: string | null;
  description: string;
}): string[] {
  const rawLower = `${job.title} ${job.specialty ?? ""} ${job.department ?? ""} ${job.description}`.toLowerCase();
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const phrase of MEDICAL_PHRASES) {
    if (rawLower.includes(phrase) && !seen.has(phrase)) {
      seen.add(phrase);
      unique.push(phrase);
    }
  }

  const tokens = rawLower
    .replace(/[^a-z0-9+#./\-\s]/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[.\-/]+|[.\-/]+$/g, ""))
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t));

  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
    }
    if (unique.length >= 25) break;
  }
  return unique;
}

function matchesKeywordOrSynonym(searchableCvText: string, keyword: string): boolean {
  if (searchableCvText.includes(keyword)) {
    return true;
  }
  const group = MEDICAL_SYNONYM_GROUPS.find((g) => g.includes(keyword));
  if (!group) {
    return false;
  }
  return group.some((alias) => searchableCvText.includes(alias));
}

export const cvAtsService = {
  evaluateCv(params: {
    cvData: CvDataInput;
    templateKey: CvTemplateKey;
    cvVersion: number;
    experienceYears: number;
    targetJob?: {
      title: string;
      specialty: string | null;
      department: string | null;
      description: string;
    } | null;
  }): AtsReport {
    const { cvData, templateKey, cvVersion, experienceYears, targetJob } = params;
    const isFresherMode =
      templateKey === "ATS_FRESHER" ||
      (experienceYears === 0 && cvData.workExperience.length === 0);

    const checks: AtsCheckItem[] = [];
    const issues: AtsIssue[] = [];
    const suggestions: string[] = [];

    // 1. Contact Details (15 pts)
    let contactScore = 0;
    if (cvData.contact.fullName.trim().length >= 2) contactScore += 4;
    else issues.push({ severity: "HIGH", section: "Contact", message: "Full name is missing." });

    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cvData.contact.email.trim())) contactScore += 4;
    else issues.push({ severity: "HIGH", section: "Contact", message: "Valid email address is required." });

    if (cvData.contact.phone.trim().length >= 7) contactScore += 4;
    else {
      issues.push({ severity: "MEDIUM", section: "Contact", message: "Phone number is missing." });
      suggestions.push("Add a reachable phone number in Contact Information.");
    }

    if (cvData.contact.city.trim() || cvData.contact.country.trim()) contactScore += 3;
    else suggestions.push("Add your city and country so recruiters can verify location.");

    checks.push({
      key: "contact_details",
      label: "Contact Information",
      passed: contactScore >= 12,
      score: contactScore,
      maxScore: 15,
      detail: `${contactScore}/15 — Name, email, phone, and location in document body.`,
    });

    // 2. Section Headings & Structure (20 pts)
    let structureScore = 0;
    if (cvData.professionalSummary.trim().length > 0) structureScore += 5;
    if (cvData.education.length > 0) structureScore += 5;
    if (cvData.skills.length > 0) structureScore += 5;
    if (isFresherMode) {
      // Freshers are not penalized for missing workExperience
      structureScore += 5;
    } else if (cvData.workExperience.length > 0) {
      structureScore += 5;
    } else {
      issues.push({
        severity: "MEDIUM",
        section: "Work Experience",
        message: "Work Experience section is empty for an experienced profile.",
      });
      suggestions.push("Add your clinical or healthcare work experience, or switch to the ATS Fresher template if you are a recent graduate.");
    }

    checks.push({
      key: "section_headings",
      label: "Standard Section Headings",
      passed: structureScore >= 15,
      score: structureScore,
      maxScore: 20,
      detail: isFresherMode
        ? "Fresher-friendly structure evaluated without penalizing missing work experience."
        : "Evaluated standard headings: Summary, Work Experience, Education, and Skills.",
    });

    // 3. Content Completeness (25 pts)
    let contentScore = 0;
    const summaryLen = cvData.professionalSummary.trim().length;
    if (summaryLen >= 80) contentScore += 8;
    else if (summaryLen >= 30) {
      contentScore += 5;
      suggestions.push("Expand your Professional Summary to 2–4 concise sentences highlighting core qualifications.");
    } else {
      issues.push({
        severity: "HIGH",
        section: "Professional Summary",
        message: "Professional Summary is missing or too short.",
      });
      suggestions.push("Write a concise Professional Summary tailored to your healthcare specialty.");
    }

    if (cvData.education.length > 0 && cvData.education.every((e) => e.degree.trim() && e.institution.trim())) {
      contentScore += isFresherMode ? 10 : 6;
    } else {
      issues.push({
        severity: "HIGH",
        section: "Education",
        message: "Add at least one complete Education entry (degree and institution).",
      });
    }

    if (cvData.skills.length >= 5) contentScore += 7;
    else if (cvData.skills.length >= 2) {
      contentScore += 4;
      suggestions.push("Add at least 5 relevant clinical or technical skills you possess.");
    } else {
      issues.push({
        severity: "MEDIUM",
        section: "Skills",
        message: "Skills section has fewer than 2 skills.",
      });
    }

    if (!isFresherMode) {
      const hasDetailedExp =
        cvData.workExperience.length > 0 &&
        cvData.workExperience.some((w) => w.responsibilities.trim().length >= 25);
      if (hasDetailedExp) contentScore += 4;
      else if (cvData.workExperience.length > 0) {
        contentScore += 2;
        suggestions.push("Add clear bullet points describing your clinical duties and outcomes in Work Experience.");
      }
    }

    checks.push({
      key: "content_completeness",
      label: "Content Completeness",
      passed: contentScore >= 18,
      score: Math.min(25, contentScore),
      maxScore: 25,
      detail: `${Math.min(25, contentScore)}/25 — Summary, education, skills, and experience depth.`,
    });

    // 4. Date Consistency (15 pts)
    let dateScore = 15;
    for (let i = 0; i < cvData.workExperience.length; i++) {
      const exp = cvData.workExperience[i];
      const start = parseComparableDate(exp.startDate);
      if (!start) {
        dateScore -= 5;
        issues.push({
          severity: "MEDIUM",
          section: "Work Experience",
          message: `Experience #${i + 1} (${exp.designation || "Role"}) has an inconsistent start date format. Use YYYY-MM.`,
        });
        continue;
      }
      if (!exp.currentlyWorking) {
        const end = parseComparableDate(exp.endDate);
        if (!end) {
          dateScore -= 4;
          issues.push({
            severity: "LOW",
            section: "Work Experience",
            message: `Experience #${i + 1} is missing a valid end date (YYYY-MM) or 'Currently working' flag.`,
          });
        } else if (end < start) {
          dateScore -= 6;
          issues.push({
            severity: "HIGH",
            section: "Work Experience",
            message: `Experience #${i + 1} has an end date earlier than its start date.`,
          });
        }
      }
    }
    dateScore = Math.max(0, dateScore);
    if (dateScore < 15) {
      suggestions.push("Standardize all employment dates to YYYY-MM format with valid chronological ranges.");
    }

    checks.push({
      key: "date_consistency",
      label: "Date Consistency",
      passed: dateScore >= 12,
      score: dateScore,
      maxScore: 15,
      detail: `${dateScore}/15 — Chronological and YYYY-MM format validation.`,
    });

    // 5. Formatting, Reading Order & Text Extraction Readiness (25 pts)
    let formatScore = 20; // Single-column template + logical reading order + searchable text guaranteed by exporter
    const searchable = buildSearchableCvText(cvData);
    const hasEmojiOrControl = /[\u{1F300}-\u{1FAFF}]/u.test(searchable);
    if (hasEmojiOrControl) {
      formatScore -= 5;
      issues.push({
        severity: "LOW",
        section: "Formatting",
        message: "Remove emojis or decorative symbols for cleaner ATS text extraction.",
      });
    } else {
      formatScore += 5;
    }

    checks.push({
      key: "ats_formatting_extraction",
      label: "Single-Column Reading Order & Text Extraction",
      passed: formatScore >= 20,
      score: formatScore,
      maxScore: 25,
      detail: `Template ${templateKey} uses a single-column text-based layout with standard fonts and logical reading order.`,
    });

    const atsScore = Math.min(
      100,
      checks.reduce((sum, item) => sum + item.score, 0)
    );

    // Separate Job Match Score (only when a published targetJob is linked)
    let jobMatchScore: number | null = null;
    let matchedKeywords: string[] = [];
    let missingRequirements: string[] = [];

    if (targetJob) {
      const keywords = extractJobKeywords(targetJob);
      if (keywords.length > 0) {
        matchedKeywords = keywords.filter((kw) => matchesKeywordOrSynonym(searchable, kw));
        missingRequirements = keywords.filter((kw) => !matchesKeywordOrSynonym(searchable, kw));
        jobMatchScore = Math.round((matchedKeywords.length / keywords.length) * 100);
        if (missingRequirements.length > 0) {
          suggestions.push(
            `Review target job keywords (${missingRequirements.slice(0, 5).join(", ")}) and include any that reflect your genuine experience.`
          );
        }
      } else {
        jobMatchScore = 0;
      }
    }

    return {
      atsScore,
      jobMatchScore,
      isFresherMode,
      disclaimer:
        "This rule-based score estimates ATS formatting and keyword alignment; it does not guarantee acceptance by every employer ATS.",
      checks,
      issues,
      suggestions: Array.from(new Set(suggestions)),
      matchedKeywords,
      missingRequirements,
      checkedAt: new Date().toISOString(),
      cvVersion,
    };
  },
};
