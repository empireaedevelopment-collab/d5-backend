import fs from "fs";
import path from "path";
import PDFDocument from "pdfkit";
import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  TextRun,
} from "docx";
import type { CvTemplateKey } from "../generated/prisma/client";
import { AppError } from "../utils/AppError";
import type { CvDataInput } from "../validators/cv.validator";

type SectionKey =
  | "SUMMARY"
  | "EXPERIENCE"
  | "EDUCATION"
  | "SKILLS"
  | "CERTIFICATIONS"
  | "LANGUAGES";

type FontScript = "LATIN" | "MALAYALAM" | "ARABIC";

interface FontFamilyPaths {
  latinRegular: string;
  latinBold: string;
  malayalamRegular: string;
  malayalamBold: string;
  arabicRegular: string;
  arabicBold: string;
}

function resolveBundledFonts(): FontFamilyPaths {
  const candidateDirs = [
    path.resolve(__dirname, "../../assets/fonts"),
    path.resolve(process.cwd(), "assets/fonts"),
    path.resolve(process.cwd(), "backend/assets/fonts"),
  ];

  for (const dir of candidateDirs) {
    const paths: FontFamilyPaths = {
      latinRegular: path.join(dir, "NotoSans-Regular.ttf"),
      latinBold: path.join(dir, "NotoSans-Bold.ttf"),
      malayalamRegular: path.join(dir, "NotoSansMalayalam-Regular.ttf"),
      malayalamBold: path.join(dir, "NotoSansMalayalam-Bold.ttf"),
      arabicRegular: path.join(dir, "NotoSansArabic-Regular.ttf"),
      arabicBold: path.join(dir, "NotoSansArabic-Bold.ttf"),
    };
    if (
      fs.existsSync(paths.latinRegular) &&
      fs.existsSync(paths.latinBold) &&
      fs.existsSync(paths.malayalamRegular) &&
      fs.existsSync(paths.malayalamBold) &&
      fs.existsSync(paths.arabicRegular) &&
      fs.existsSync(paths.arabicBold)
    ) {
      return paths;
    }
  }

  throw new AppError(
    "Required Unicode CV export fonts are missing on the server.",
    500
  );
}

function detectCharScript(cp: number): FontScript | "NEUTRAL" {
  if (cp >= 0x0d00 && cp <= 0x0d7f) return "MALAYALAM";
  if (
    (cp >= 0x0600 && cp <= 0x06ff) ||
    (cp >= 0x0750 && cp <= 0x077f) ||
    (cp >= 0x08a0 && cp <= 0x08ff) ||
    (cp >= 0xfb50 && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfeff)
  ) {
    return "ARABIC";
  }
  if (cp === 0x0020 || cp === 0x00a0 || cp === 0x002e || cp === 0x002c) {
    return "NEUTRAL";
  }
  return "LATIN";
}

interface TextRunSegment {
  script: FontScript;
  text: string;
}

/**
 * Splits text into script-specific runs so Malayalam, Arabic, and Latin/INR
 * render with their dedicated Noto Sans font while keeping spaces attached
 * to adjacent RTL/Indic runs for proper shaping and BiDi order.
 */
function segmentTextByScript(input: string): TextRunSegment[] {
  const chars = Array.from(input);
  if (chars.length === 0) return [];

  const scripts: FontScript[] = [];
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0) ?? 0x20;
    const detected = detectCharScript(cp);
    if (detected !== "NEUTRAL") {
      scripts.push(detected);
      continue;
    }
    // Look ahead/behind so spaces between Arabic or Malayalam words stay in that script's run
    const prev = i > 0 ? scripts[i - 1] : null;
    let nextNonNeutral: FontScript | null = null;
    for (let j = i + 1; j < chars.length; j++) {
      const nextCp = chars[j].codePointAt(0) ?? 0x20;
      const nextDet = detectCharScript(nextCp);
      if (nextDet !== "NEUTRAL") {
        nextNonNeutral = nextDet;
        break;
      }
    }
    if (prev && prev === nextNonNeutral) {
      scripts.push(prev);
    } else if (prev === "ARABIC" && nextNonNeutral === "ARABIC") {
      scripts.push("ARABIC");
    } else {
      scripts.push("LATIN");
    }
  }

  const segments: TextRunSegment[] = [];
  for (let i = 0; i < chars.length; i++) {
    const script = scripts[i];
    const last = segments[segments.length - 1];
    if (last && last.script === script) {
      last.text += chars[i];
    } else {
      segments.push({ script, text: chars[i] });
    }
  }
  return segments;
}

function getSectionOrder(templateKey: CvTemplateKey): SectionKey[] {
  if (templateKey === "ATS_CLINICAL") {
    return ["SUMMARY", "CERTIFICATIONS", "EXPERIENCE", "SKILLS", "EDUCATION", "LANGUAGES"];
  }
  if (templateKey === "ATS_FRESHER") {
    return ["SUMMARY", "EDUCATION", "SKILLS", "CERTIFICATIONS", "EXPERIENCE", "LANGUAGES"];
  }
  return ["SUMMARY", "EXPERIENCE", "EDUCATION", "SKILLS", "CERTIFICATIONS", "LANGUAGES"];
}

function formatLocation(cvData: CvDataInput): string {
  return [cvData.contact.city, cvData.contact.state, cvData.contact.country]
    .map((v) => v?.trim())
    .filter(Boolean)
    .join(", ");
}

function formatContactLine(cvData: CvDataInput): string {
  return [
    cvData.contact.email,
    cvData.contact.phone,
    formatLocation(cvData),
    cvData.contact.linkedinUrl,
  ]
    .map((v) => v?.trim())
    .filter(Boolean)
    .join("  |  ");
}

function parseBulletLines(text: string | undefined): string[] {
  if (!text?.trim()) return [];
  return text
    .split("\n")
    .map((line) => line.replace(/^[•\-\*]\s*/, "").trim())
    .filter(Boolean);
}

function sanitizeControlChars(text: string): string {
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

export const cvExportService = {
  async generatePdfBuffer(params: {
    cvData: CvDataInput;
    templateKey: CvTemplateKey;
    targetRole?: string | null;
  }): Promise<Buffer> {
    const { cvData, templateKey, targetRole } = params;
    const fontPaths = resolveBundledFonts();

    return new Promise<Buffer>((resolve, reject) => {
      const doc = new PDFDocument({
        size: "A4",
        margin: 48,
        info: {
          Title: sanitizeControlChars(cvData.contact.fullName || "Curriculum Vitae"),
          Author: sanitizeControlChars(cvData.contact.fullName || "D5 Connect Candidate"),
        },
      });

      doc.registerFont("LatinRegular", fontPaths.latinRegular);
      doc.registerFont("LatinBold", fontPaths.latinBold);
      doc.registerFont("MalayalamRegular", fontPaths.malayalamRegular);
      doc.registerFont("MalayalamBold", fontPaths.malayalamBold);
      doc.registerFont("ArabicRegular", fontPaths.arabicRegular);
      doc.registerFont("ArabicBold", fontPaths.arabicBold);

      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", (err: Error) => reject(err));

      const fontNameFor = (script: FontScript, bold: boolean): string => {
        if (script === "MALAYALAM") return bold ? "MalayalamBold" : "MalayalamRegular";
        if (script === "ARABIC") return bold ? "ArabicBold" : "ArabicRegular";
        return bold ? "LatinBold" : "LatinRegular";
      };

      const verifyGlyphCoverage = (text: string, script: FontScript, bold: boolean) => {
        const fontName = fontNameFor(script, bold);
        doc.font(fontName);
        const internalFont = (doc as unknown as {
          _font?: { font?: { hasGlyphForCodePoint?: (cp: number) => boolean } };
        })._font?.font;
        if (!internalFont?.hasGlyphForCodePoint) return;

        for (const ch of text) {
          const cp = ch.codePointAt(0);
          if (cp === undefined || cp === 0x0a || cp === 0x0d || cp === 0x20 || cp === 0x09) {
            continue;
          }
          if (!internalFont.hasGlyphForCodePoint(cp)) {
            throw new AppError(
              `PDF export cannot render unsupported character "${ch}" (U+${cp.toString(16).toUpperCase()}). Please remove unsupported symbols or export as DOCX.`,
              400
            );
          }
        }
      };

      const drawRichText = (
        rawText: string,
        opts: {
          bold?: boolean;
          fontSize: number;
          color: string;
          lineGap?: number;
          indent?: number;
          characterSpacing?: number;
        }
      ) => {
        const cleaned = sanitizeControlChars(rawText);
        if (!cleaned) return;
        const lines = cleaned.split("\n");
        const isBold = Boolean(opts.bold);

        for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
          const line = lines[lineIdx];
          if (!line) {
            doc.moveDown(0.35);
            continue;
          }
          const segments = segmentTextByScript(line);
          for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            verifyGlyphCoverage(seg.text, seg.script, isBold);
            const isLast = i === segments.length - 1;
            doc
              .font(fontNameFor(seg.script, isBold))
              .fontSize(opts.fontSize)
              .fillColor(opts.color)
              .text(seg.text, {
                continued: !isLast,
                lineGap: opts.lineGap,
                indent: i === 0 ? opts.indent : undefined,
                characterSpacing: opts.characterSpacing,
              });
          }
        }
      };

      const pageBottom = () => doc.page.height - doc.page.margins.bottom;
      const ensureSpace = (neededHeight: number) => {
        if (doc.y + neededHeight > pageBottom()) {
          doc.addPage();
        }
      };

      const drawSectionHeading = (heading: string) => {
        ensureSpace(44);
        doc.moveDown(0.5);
        drawRichText(heading.toUpperCase(), {
          bold: true,
          fontSize: 10.5,
          color: "#0F172A",
          characterSpacing: 0.6,
        });
        const lineY = doc.y + 2;
        doc
          .moveTo(doc.page.margins.left, lineY)
          .lineTo(doc.page.width - doc.page.margins.right, lineY)
          .lineWidth(0.75)
          .strokeColor("#CBD5E1")
          .stroke();
        doc.y = lineY + 6;
      };

      try {
        // Header
        drawRichText(cvData.contact.fullName || "Candidate Name", {
          bold: true,
          fontSize: 18,
          color: "#020617",
        });

        const headline = cvData.headline?.trim() || targetRole?.trim() || "";
        if (headline) {
          doc.moveDown(0.15);
          drawRichText(headline, {
            bold: true,
            fontSize: 10.5,
            color: "#334155",
          });
        }

        const contactLine = formatContactLine(cvData);
        if (contactLine) {
          doc.moveDown(0.25);
          drawRichText(contactLine, {
            fontSize: 9.5,
            color: "#475569",
          });
        }

        const headerRuleY = doc.y + 6;
        doc
          .moveTo(doc.page.margins.left, headerRuleY)
          .lineTo(doc.page.width - doc.page.margins.right, headerRuleY)
          .lineWidth(1)
          .strokeColor("#94A3B8")
          .stroke();
        doc.y = headerRuleY + 8;

        const order = getSectionOrder(templateKey);

        for (const sec of order) {
          if (sec === "SUMMARY" && cvData.professionalSummary?.trim()) {
            drawSectionHeading("Professional Summary");
            drawRichText(cvData.professionalSummary.trim(), {
              fontSize: 10,
              color: "#1E293B",
              lineGap: 2.5,
            });
          }

          if (sec === "EXPERIENCE" && cvData.workExperience.length > 0) {
            drawSectionHeading("Work Experience");
            for (const exp of cvData.workExperience) {
              ensureSpace(50);
              const titleLine = `${exp.designation || "Role"} — ${exp.organization || "Organization"}`;
              const dateLine = `${exp.startDate || "Start"} – ${
                exp.currentlyWorking ? "Present" : exp.endDate || "Present"
              }`;
              drawRichText(titleLine, {
                bold: true,
                fontSize: 10.5,
                color: "#0F172A",
              });
              drawRichText(dateLine, {
                fontSize: 9.5,
                color: "#475569",
              });

              const bullets = parseBulletLines(exp.responsibilities);
              for (const bullet of bullets) {
                ensureSpace(22);
                drawRichText(`• ${bullet}`, {
                  fontSize: 10,
                  color: "#1E293B",
                  indent: 10,
                  lineGap: 2,
                });
              }
              doc.moveDown(0.35);
            }
          }

          if (sec === "EDUCATION" && cvData.education.length > 0) {
            drawSectionHeading("Education");
            for (const edu of cvData.education) {
              ensureSpace(34);
              const degreeText = `${edu.degree}${
                edu.specialization ? ` (${edu.specialization})` : ""
              }`;
              drawRichText(degreeText, {
                bold: true,
                fontSize: 10.5,
                color: "#0F172A",
              });
              const instLine = `${edu.institution}${
                edu.graduationYear ? ` | ${edu.graduationYear}` : ""
              }`;
              drawRichText(instLine, {
                fontSize: 9.5,
                color: "#334155",
              });
              doc.moveDown(0.25);
            }
          }

          if (sec === "SKILLS" && cvData.skills.length > 0) {
            drawSectionHeading("Skills");
            const skillsLine = cvData.skills
              .map((s) => s.name.trim())
              .filter(Boolean)
              .join(" • ");
            drawRichText(skillsLine, {
              fontSize: 10,
              color: "#1E293B",
              lineGap: 2.5,
            });
          }

          if (sec === "CERTIFICATIONS" && cvData.certifications.length > 0) {
            drawSectionHeading("Certifications & Registrations");
            for (const cert of cvData.certifications) {
              ensureSpace(22);
              const certLine = [
                cert.name,
                cert.issuer ? `— ${cert.issuer}` : "",
                cert.year ? `(${cert.year})` : "",
                cert.licenseNumber ? `| Reg/License: ${cert.licenseNumber}` : "",
              ]
                .filter(Boolean)
                .join(" ");
              drawRichText(`• ${certLine}`, {
                fontSize: 10,
                color: "#1E293B",
                indent: 10,
                lineGap: 2,
              });
            }
          }

          if (sec === "LANGUAGES" && cvData.languages.length > 0) {
            drawSectionHeading("Languages");
            const langLine = cvData.languages
              .map((l) => (l.proficiency ? `${l.language} (${l.proficiency})` : l.language))
              .join(" • ");
            drawRichText(langLine, {
              fontSize: 10,
              color: "#1E293B",
            });
          }
        }

        doc.end();
      } catch (err) {
        reject(err);
      }
    });
  },

  async generateDocxBuffer(params: {
    cvData: CvDataInput;
    templateKey: CvTemplateKey;
    targetRole?: string | null;
  }): Promise<Buffer> {
    const { cvData, templateKey, targetRole } = params;
    const children: Paragraph[] = [];

    const addSectionHeading = (title: string) => {
      children.push(
        new Paragraph({
          spacing: { before: 220, after: 100 },
          border: {
            bottom: {
              color: "CBD5E1",
              size: 6,
              style: BorderStyle.SINGLE,
            },
          },
          children: [
            new TextRun({
              text: title.toUpperCase(),
              bold: true,
              size: 21,
              font: "Calibri",
              color: "0F172A",
            }),
          ],
        })
      );
    };

    // Header
    children.push(
      new Paragraph({
        alignment: AlignmentType.LEFT,
        spacing: { after: 60 },
        children: [
          new TextRun({
            text: cvData.contact.fullName || "Candidate Name",
            bold: true,
            size: 34,
            font: "Calibri",
            color: "020617",
          }),
        ],
      })
    );

    const headline = cvData.headline?.trim() || targetRole?.trim() || "";
    if (headline) {
      children.push(
        new Paragraph({
          spacing: { after: 60 },
          children: [
            new TextRun({
              text: headline,
              bold: true,
              size: 22,
              font: "Calibri",
              color: "334155",
            }),
          ],
        })
      );
    }

    const contactLine = formatContactLine(cvData);
    if (contactLine) {
      children.push(
        new Paragraph({
          spacing: { after: 140 },
          border: {
            bottom: {
              color: "94A3B8",
              size: 8,
              style: BorderStyle.SINGLE,
            },
          },
          children: [
            new TextRun({
              text: contactLine,
              size: 19,
              font: "Calibri",
              color: "475569",
            }),
          ],
        })
      );
    }

    const order = getSectionOrder(templateKey);

    for (const sec of order) {
      if (sec === "SUMMARY" && cvData.professionalSummary?.trim()) {
        addSectionHeading("Professional Summary");
        children.push(
          new Paragraph({
            spacing: { after: 100 },
            children: [
              new TextRun({
                text: cvData.professionalSummary.trim(),
                size: 21,
                font: "Calibri",
                color: "1E293B",
              }),
            ],
          })
        );
      }

      if (sec === "EXPERIENCE" && cvData.workExperience.length > 0) {
        addSectionHeading("Work Experience");
        for (const exp of cvData.workExperience) {
          children.push(
            new Paragraph({
              spacing: { before: 80, after: 40 },
              children: [
                new TextRun({
                  text: `${exp.designation || "Role"} — ${exp.organization || "Organization"}`,
                  bold: true,
                  size: 21,
                  font: "Calibri",
                  color: "0F172A",
                }),
              ],
            })
          );
          children.push(
            new Paragraph({
              spacing: { after: 60 },
              children: [
                new TextRun({
                  text: `${exp.startDate || "Start"} – ${
                    exp.currentlyWorking ? "Present" : exp.endDate || "Present"
                  }`,
                  size: 19,
                  font: "Calibri",
                  color: "475569",
                }),
              ],
            })
          );

          const bullets = parseBulletLines(exp.responsibilities);
          for (const bullet of bullets) {
            children.push(
              new Paragraph({
                bullet: { level: 0 },
                spacing: { after: 40 },
                children: [
                  new TextRun({
                    text: bullet,
                    size: 20,
                    font: "Calibri",
                    color: "1E293B",
                  }),
                ],
              })
            );
          }
        }
      }

      if (sec === "EDUCATION" && cvData.education.length > 0) {
        addSectionHeading("Education");
        for (const edu of cvData.education) {
          children.push(
            new Paragraph({
              spacing: { before: 60, after: 20 },
              children: [
                new TextRun({
                  text: `${edu.degree}${
                    edu.specialization ? ` (${edu.specialization})` : ""
                  }`,
                  bold: true,
                  size: 21,
                  font: "Calibri",
                  color: "0F172A",
                }),
              ],
            })
          );
          children.push(
            new Paragraph({
              spacing: { after: 80 },
              children: [
                new TextRun({
                  text: `${edu.institution}${
                    edu.graduationYear ? ` | ${edu.graduationYear}` : ""
                  }`,
                  size: 19,
                  font: "Calibri",
                  color: "334155",
                }),
              ],
            })
          );
        }
      }

      if (sec === "SKILLS" && cvData.skills.length > 0) {
        addSectionHeading("Skills");
        children.push(
          new Paragraph({
            spacing: { after: 100 },
            children: [
              new TextRun({
                text: cvData.skills
                  .map((s) => s.name.trim())
                  .filter(Boolean)
                  .join(" • "),
                size: 20,
                font: "Calibri",
                color: "1E293B",
              }),
            ],
          })
        );
      }

      if (sec === "CERTIFICATIONS" && cvData.certifications.length > 0) {
        addSectionHeading("Certifications & Registrations");
        for (const cert of cvData.certifications) {
          const certText = [
            cert.name,
            cert.issuer ? `— ${cert.issuer}` : "",
            cert.year ? `(${cert.year})` : "",
            cert.licenseNumber ? `| Reg/License: ${cert.licenseNumber}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          children.push(
            new Paragraph({
              bullet: { level: 0 },
              spacing: { after: 40 },
              children: [
                new TextRun({
                  text: certText,
                  size: 20,
                  font: "Calibri",
                  color: "1E293B",
                }),
              ],
            })
          );
        }
      }

      if (sec === "LANGUAGES" && cvData.languages.length > 0) {
        addSectionHeading("Languages");
        children.push(
          new Paragraph({
            spacing: { after: 80 },
            children: [
              new TextRun({
                text: cvData.languages
                  .map((l) => (l.proficiency ? `${l.language} (${l.proficiency})` : l.language))
                  .join(" • "),
                size: 20,
                font: "Calibri",
                color: "1E293B",
              }),
            ],
          })
        );
      }
    }

    const doc = new Document({
      sections: [
        {
          properties: {
            page: {
              size: {
                width: 11906,
                height: 16838,
              },
              margin: {
                top: 960,
                right: 960,
                bottom: 960,
                left: 960,
              },
            },
          },
          children,
        },
      ],
    });

    return Packer.toBuffer(doc);
  },
};
