import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface LabourCardPdfData {
  companyName: string;
  /** Optional company logo stream (already tenant-validated). */
  companyLogo?: Buffer | null;
  labourId: string;
  displayName: string;
  skillCategory: string;
  skillLevel: string | null;
  tradeCategory: string | null;
  jobRole: string | null;
  siteName: string;
  siteCode: string;
  contractorName: string | null;
  issuedAt: Date;
  joiningDate?: Date | null;
  qrValue: string;
  // Restricted fields — only populated when the caller holds the sensitive
  // grant AND the print flags were enabled. Never printed otherwise.
  contactPhone: string | null;
  address: string | null;
  bloodGroup?: string | null;
  /** Optional worker photograph stream (already tenant/scope validated). */
  photo?: Buffer | null;
}

const COLORS = {
  orange: '#EA580C',
  charcoal: '#27272A',
  peach: '#FFF7ED',
  border: '#CBD5E1',
  darkText: '#0F172A',
  mutedText: '#475569',
  white: '#FFFFFF',
  photoBg: '#F8FAFC',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDate(d: Date): string {
  const day = String(d.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[d.getUTCMonth()] ?? 'Jan';
  const yr = d.getUTCFullYear();
  return `${day}-${mon}-${yr}`;
}

function formatSkillLevel(data: LabourCardPdfData): string {
  const primary = data.jobRole ?? data.tradeCategory ?? data.skillCategory;
  const levelPart = data.skillLevel ? `${data.skillCategory} / ${data.skillLevel}` : data.skillCategory;
  if (primary === data.skillCategory) {
    return levelPart;
  }
  return `${primary} (${levelPart})`;
}

function collect(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on('error', reject);
  });
}

function drawSlantBar(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  skew: number,
  fill: string,
) {
  doc
    .save()
    .moveTo(x + skew, y)
    .lineTo(x + skew + w, y)
    .lineTo(x + w, y + h)
    .lineTo(x, y + h)
    .closePath()
    .fill(fill)
    .restore();
}

function drawPillField(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  labelFill: string,
) {
  const labelW = 84;
  // Value container
  doc.save().roundedRect(x, y, w, h, 4).fillAndStroke(COLORS.white, COLORS.border).restore();

  // Left label pill with slanted right edge
  doc
    .save()
    .moveTo(x + 4, y)
    .lineTo(x + labelW + 6, y)
    .lineTo(x + labelW - 4, y + h)
    .lineTo(x + 4, y + h)
    .quadraticCurveTo(x, y + h, x, y + h - 4)
    .lineTo(x, y + 4)
    .quadraticCurveTo(x, y, x + 4, y)
    .closePath()
    .fill(labelFill)
    .restore();

  // Accent stripe on slanted edge when charcoal
  if (labelFill === COLORS.charcoal) {
    doc
      .save()
      .moveTo(x + labelW + 6, y)
      .lineTo(x + labelW + 10, y)
      .lineTo(x + labelW, y + h)
      .lineTo(x + labelW - 4, y + h)
      .closePath()
      .fill(COLORS.orange)
      .restore();
  }

  doc
    .fillColor(COLORS.white)
    .font('Helvetica-Bold')
    .fontSize(9)
    .text(label, x + 8, y + 8, { width: labelW - 12 });

  doc
    .fillColor(COLORS.darkText)
    .font('Helvetica-Bold')
    .fontSize(10)
    .text(value, x + labelW + 14, y + 7, { width: w - labelW - 20, ellipsis: true });
}

function drawDetailRow(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  h: number,
  label: string,
  value: string,
  isLast: boolean,
) {
  const labelW = 128;
  // Peach label background
  doc.save().rect(x, y, labelW, h).fill(COLORS.peach).restore();
  // Orange left accent marker
  doc.save().rect(x, y + 3, 3, h - 6).fill(COLORS.orange).restore();
  // White value background
  doc.save().rect(x + labelW, y, w - labelW, h).fill(COLORS.white).restore();

  if (!isLast) {
    doc
      .save()
      .moveTo(x, y + h)
      .lineTo(x + w, y + h)
      .lineWidth(0.75)
      .stroke(COLORS.border)
      .restore();
  }

  doc
    .fillColor(COLORS.darkText)
    .font('Helvetica-Bold')
    .fontSize(8.5)
    .text(label, x + 12, y + 7, { width: labelW - 16 });

  doc
    .fillColor(COLORS.darkText)
    .font('Helvetica')
    .fontSize(9)
    .text(value, x + labelW + 10, y + 7, { width: w - labelW - 16, ellipsis: true });
}

/**
 * Renders the printable labour card (A5 landscape). Field allowlist only —
 * government IDs, bank details, and raw QR text are never printed.
 * The QR encodes only the opaque card identifier.
 */
export async function renderLabourCardPdf(data: LabourCardPdfData): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A5', layout: 'landscape', margin: 16 });
  const done = collect(doc);

  const x = 16;
  const y = 16;
  const w = doc.page.width - 32; // ~563pt
  const h = doc.page.height - 32; // ~387pt

  // Outer card frame
  doc
    .save()
    .lineWidth(1.5)
    .roundedRect(x, y, w, h, 8)
    .fillAndStroke(COLORS.white, COLORS.charcoal)
    .restore();

  // ── Header Band ─────────────────────────────────────────────────────────────
  const headerY = y + 10;
  const headerH = 44;
  let companyTextX = x + 14;

  if (data.companyLogo !== null && data.companyLogo !== undefined) {
    try {
      doc.image(data.companyLogo, x + 14, headerY + 2, {
        fit: [46, 40],
        align: 'center',
        valign: 'center',
      });
      companyTextX = x + 66;
    } catch {
      // Fall back to text-only company header if image bytes are invalid
    }
  }

  doc
    .fillColor(COLORS.orange)
    .font('Helvetica-Bold')
    .fontSize(12)
    .text(data.companyName || 'Company', companyTextX, headerY + 8, {
      width: 215 - (companyTextX - (x + 14)),
      ellipsis: true,
    });

  // Diagonal accent bars + Orange banner
  const bannerStartX = x + 266;
  const bannerEndX = x + w - 10;
  drawSlantBar(doc, bannerStartX - 28, headerY + 4, 10, 36, 12, COLORS.charcoal);
  drawSlantBar(doc, bannerStartX - 14, headerY + 4, 6, 36, 12, COLORS.orange);

  doc
    .save()
    .moveTo(bannerStartX + 4, headerY + 4)
    .lineTo(bannerEndX, headerY + 4)
    .lineTo(bannerEndX, headerY + 40)
    .lineTo(bannerStartX - 8, headerY + 40)
    .closePath()
    .fill(COLORS.orange)
    .restore();

  doc
    .fillColor(COLORS.white)
    .font('Helvetica-Bold')
    .fontSize(15)
    .text('LABOUR IDENTITY CARD', bannerStartX + 8, headerY + 14, {
      width: bannerEndX - bannerStartX - 16,
      align: 'center',
    });

  // Header divider line
  doc
    .save()
    .moveTo(x + 10, headerY + headerH + 6)
    .lineTo(x + w - 10, headerY + headerH + 6)
    .lineWidth(1.5)
    .stroke(COLORS.orange)
    .restore();

  // ── Middle Section: Photo + Core Pills + QR ─────────────────────────────────
  const midY = headerY + headerH + 16;
  const photoW = 86;
  const photoH = 98;
  const photoX = x + 14;

  doc
    .save()
    .lineWidth(1)
    .roundedRect(photoX, midY, photoW, photoH, 6)
    .fillAndStroke(COLORS.photoBg, COLORS.charcoal)
    .restore();

  let photoRendered = false;
  if (data.photo !== null && data.photo !== undefined) {
    try {
      doc.save();
      doc.roundedRect(photoX + 1.5, midY + 1.5, photoW - 3, photoH - 3, 5).clip();
      doc.image(data.photo, photoX + 2, midY + 2, {
        fit: [photoW - 4, photoH - 4],
        align: 'center',
        valign: 'center',
      });
      doc.restore();
      photoRendered = true;
    } catch {
      photoRendered = false;
    }
  }
  if (!photoRendered) {
    doc
      .fillColor(COLORS.mutedText)
      .font('Helvetica')
      .fontSize(7.5)
      .text('NO PHOTO', photoX, midY + photoH / 2 - 4, { width: photoW, align: 'center' });
  }

  // Center pills
  const pillX = photoX + photoW + 14;
  const pillW = 312;
  const pillH = 26;
  drawPillField(doc, pillX, midY + 2, pillW, pillH, 'ID No.', data.labourId, COLORS.charcoal);
  drawPillField(doc, pillX, midY + 36, pillW, pillH, 'Name', data.displayName, COLORS.orange);
  drawPillField(
    doc,
    pillX,
    midY + 70,
    pillW,
    pillH,
    'Skill / Level',
    formatSkillLevel(data),
    COLORS.charcoal,
  );

  // Vertical divider
  const divX = pillX + pillW + 12;
  doc
    .save()
    .moveTo(divX, midY + 2)
    .lineTo(divX, midY + photoH)
    .lineWidth(0.75)
    .stroke(COLORS.border)
    .restore();

  // QR Box + Caption
  const qrBoxX = divX + 12;
  const qrBoxW = 96;
  const qrBoxH = 82;
  doc
    .save()
    .lineWidth(1)
    .roundedRect(qrBoxX, midY, qrBoxW, qrBoxH, 6)
    .fillAndStroke(COLORS.white, COLORS.charcoal)
    .restore();

  const qrPng = await QRCode.toBuffer(`LABOUR:${data.qrValue}`, {
    width: 140,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  doc.image(qrPng, qrBoxX + 12, midY + 5, { width: 72, height: 72 });

  doc
    .save()
    .lineWidth(1)
    .roundedRect(qrBoxX, midY + qrBoxH + 4, qrBoxW, 14, 3)
    .fillAndStroke(COLORS.white, COLORS.orange)
    .restore();
  doc
    .fillColor(COLORS.darkText)
    .font('Helvetica-Bold')
    .fontSize(6.5)
    .text('SCAN TO VERIFY', qrBoxX, midY + qrBoxH + 8, { width: qrBoxW, align: 'center' });

  // ── Lower Detail Table ──────────────────────────────────────────────────────
  const tableX = x + 14;
  const tableY = midY + photoH + 12;
  const tableW = w - 28;
  const rowH = 24;

  const siteDisplay = data.siteCode ? `${data.siteName} (${data.siteCode})` : data.siteName || '—';
  const rows: Array<[string, string]> = [
    ['Site', siteDisplay],
    ['Blood Group', data.bloodGroup ?? '—'],
    ['Address', data.address ?? '—'],
    ['Contractor', data.contractorName ?? 'Direct / Individual'],
    ['Mobile No.', data.contactPhone ?? '—'],
    ['Joining Date', formatDate(data.joiningDate ?? data.issuedAt)],
  ];

  // Top & bottom table frame
  doc
    .save()
    .lineWidth(0.75)
    .rect(tableX, tableY, tableW, rowH * rows.length)
    .stroke(COLORS.border)
    .restore();

  rows.forEach(([label, val], idx) => {
    drawDetailRow(doc, tableX, tableY + idx * rowH, tableW, rowH, label, val, idx === rows.length - 1);
  });

  // ── Footer Banner ───────────────────────────────────────────────────────────
  const footH = 24;
  const footY = y + h - footH - 8;
  const footX = x + 10;
  const footW = w - 20;

  doc.save().rect(footX, footY, footW, footH).fill(COLORS.orange).restore();
  drawSlantBar(doc, footX + 10, footY, 10, footH, 8, COLORS.charcoal);
  drawSlantBar(doc, footX + footW - 28, footY, 10, footH, 8, COLORS.charcoal);

  doc
    .fillColor(COLORS.white)
    .font('Helvetica-Oblique')
    .fontSize(8)
    .text(
      'This card identifies a registered worker only. Verification requires an authorized scan.',
      footX + 24,
      footY + 7,
      { width: footW - 48, align: 'center' },
    );

  doc.end();
  return done;
}
