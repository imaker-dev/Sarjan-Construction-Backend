import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface LabourCardPdfData {
  companyName: string;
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
  qrValue: string;
  // Restricted fields — only populated when the caller holds the sensitive
  // grant AND the print flags were enabled. Never printed otherwise.
  contactPhone: string | null;
  address: string | null;
  /** Optional worker photograph stream (already tenant/scope validated). */
  photo?: Buffer | null;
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

function row(
  doc: PDFKit.PDFDocument,
  x: number,
  y: number,
  w: number,
  label: string,
  value: string,
) {
  const labelW = 92;
  doc.rect(x, y, w, 18).stroke();
  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .text(label, x + 4, y + 5, { width: labelW });
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .text(value, x + labelW + 4, y + 4, { width: w - labelW - 8, ellipsis: true });
}

/**
 * Renders the printable labour card (A5 portrait). Field allowlist only —
 * government IDs, bank details, medical details, and raw QR text are never
 * printed. The QR encodes only the opaque card identifier.
 */
export async function renderLabourCardPdf(data: LabourCardPdfData): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A5', layout: 'portrait', margin: 20 });
  const done = collect(doc);
  const x = 20;
  let y = 20;
  const w = doc.page.width - 40; // ~380pt

  // Header: company + card title
  const headerH = 46;
  doc.rect(x, y, w, headerH).stroke();
  doc
    .font('Helvetica-Bold')
    .fontSize(12)
    .text('LABOUR IDENTITY CARD', x + 8, y + 7, {
      width: w - 16,
      align: 'center',
    });
  doc
    .font('Helvetica')
    .fontSize(9)
    .text(data.companyName, x + 8, y + 26, {
      width: w - 16,
      align: 'center',
    });
  y += headerH;

  // Photo box (left) + QR (right)
  const photoH = 96;
  const photoW = 78;
  const qrW = 96;
  doc.rect(x, y, photoW, photoH).stroke();
  if (data.photo !== null && data.photo !== undefined) {
    try {
      doc.image(data.photo, x + 2, y + 2, {
        fit: [photoW - 4, photoH - 4],
        align: 'center',
        valign: 'center',
      });
    } catch {
      doc
        .font('Helvetica')
        .fontSize(7)
        .text('PHOTO', x, y + photoH / 2 - 4, {
          width: photoW,
          align: 'center',
        });
    }
  } else {
    doc
      .font('Helvetica')
      .fontSize(7)
      .text('PHOTO', x, y + photoH / 2 - 4, {
        width: photoW,
        align: 'center',
      });
  }

  const qrBuffer = await QRCode.toBuffer(`LABOUR:${data.qrValue}`, {
    errorCorrectionLevel: 'M',
    margin: 0,
    width: 200,
  });
  const qrX = x + w - qrW;
  doc.rect(qrX, y, qrW, photoH).stroke();
  doc.image(qrBuffer, qrX + 6, y + 6, { fit: [qrW - 12, photoH - 22], align: 'center' });
  doc
    .font('Helvetica')
    .fontSize(6)
    .text('scan to verify at site', qrX, y + photoH - 14, {
      width: qrW,
      align: 'center',
    });

  // Identity block between photo and QR
  const midX = x + photoW;
  const midW = qrX - midX;
  doc.rect(midX, y, midW, photoH).stroke();
  doc
    .font('Helvetica-Bold')
    .fontSize(13)
    .text(data.displayName, midX + 4, y + 10, {
      width: midW - 8,
      align: 'center',
    });
  doc
    .font('Helvetica-Bold')
    .fontSize(15)
    .text(data.labourId, midX + 4, y + 34, {
      width: midW - 8,
      align: 'center',
    });
  doc
    .font('Helvetica')
    .fontSize(8)
    .text(
      `${data.skillCategory}${data.tradeCategory !== null ? ` · ${data.tradeCategory}` : ''}`,
      midX + 4,
      y + 58,
      { width: midW - 8, align: 'center' },
    );
  doc
    .font('Helvetica')
    .fontSize(7)
    .text(`Issued ${data.issuedAt.toISOString().slice(0, 10)}`, midX + 4, y + 78, {
      width: midW - 8,
      align: 'center',
    });
  y += photoH;

  // Detail rows — allowlist only
  row(
    doc,
    x,
    y,
    w,
    'Skill / Level',
    `${data.skillCategory}${data.skillLevel !== null ? ` (${data.skillLevel})` : ''}`,
  );
  y += 18;
  row(doc, x, y, w, 'Trade', data.tradeCategory ?? '—');
  y += 18;
  row(doc, x, y, w, 'Job Role', data.jobRole ?? '—');
  y += 18;
  row(doc, x, y, w, 'Site', `${data.siteName} (${data.siteCode})`);
  y += 18;
  row(doc, x, y, w, 'Contractor', data.contractorName ?? 'Direct / Individual');
  y += 18;
  if (data.contactPhone !== null) {
    row(doc, x, y, w, 'Contact', data.contactPhone);
    y += 18;
  }
  if (data.address !== null) {
    doc.rect(x, y, w, 18).stroke();
    doc
      .font('Helvetica-Bold')
      .fontSize(7.5)
      .text('Address', x + 4, y + 5, { width: 92 });
    doc
      .font('Helvetica')
      .fontSize(8)
      .text(data.address, x + 96, y + 4, {
        width: w - 100,
        height: 12,
        ellipsis: true,
      });
    y += 18;
  }

  // Footer
  const footH = 20;
  doc.rect(x, y, w, footH).stroke();
  doc
    .font('Helvetica')
    .fontSize(6.5)
    .text(
      'This card identifies a registered worker only. It is not an access credential — verification requires an authorized scan.',
      x + 6,
      y + 6,
      { width: w - 12, align: 'center' },
    );

  doc.end();
  return done;
}
