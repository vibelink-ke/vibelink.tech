import QRCode from 'qrcode';

/**
 * A printable staff ID as a PDF the size of a bank card (85.6 × 54 mm, CR80): page 1 the front (company, photo, name,
 * role, employee number, valid until), page 2 the back (the QR code customers scan, what to do if found). Any print
 * shop can print it on a PVC card, or it can be printed on paper and laminated.
 *
 * card: { name, role, photoData, company, companyPhone, employeeNo, expiresAt, verifyUrl }
 */
const BLUE = [22, 82, 217];
const DARK = [14, 60, 158];
const INK = [22, 26, 23];
const MUTED = [107, 114, 105];
const fmt = (v) => (v ? new Date(`${String(v).slice(0, 10)}T12:00:00`).toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const plain = (t) => String(t ?? '').replace(/[^\u0000-ÿ–—‘’“”•]/g, '');

/** The photo as a square, centre-cropped JPEG, so any shape of upload fills the round frame without stretching. */
async function squarePhoto(dataUrl) {
  if (!dataUrl) return null;
  try {
    const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = dataUrl; });
    const side = Math.min(img.width, img.height);
    const c = document.createElement('canvas');
    c.width = 400; c.height = 400;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, 400, 400);
    g.beginPath(); g.arc(200, 200, 200, 0, Math.PI * 2); g.clip();
    g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 400, 400);
    return c.toDataURL('image/jpeg', 0.9);
  } catch { return null; }
}

/** Any logo (PNG, JPEG, WebP, SVG) redrawn as a PNG the PDF can hold, with its width and height for the aspect ratio. */
async function logoPng(dataUrl) {
  if (!dataUrl) return null;
  try {
    const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = dataUrl; });
    const w = img.naturalWidth || img.width || 300; const h = img.naturalHeight || img.height || 100;
    const scale = Math.min(1, 900 / w);
    const c = document.createElement('canvas');
    c.width = Math.round(w * scale); c.height = Math.round(h * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return { data: c.toDataURL('image/png'), w: c.width, h: c.height };
  } catch { return null; }
}

export async function downloadIdCard(card) {
  const { jsPDF } = await import('jspdf');
  const W = 85.6; const H = 54;
  const doc = new jsPDF({ unit: 'mm', format: [H, W], orientation: 'landscape' });

  // Front.
  doc.setFillColor(...BLUE); doc.rect(0, 0, W, 11, 'F');
  doc.setFillColor(...DARK); doc.rect(0, 11, W, 1.2, 'F');
  const logo = await logoPng(card.logoData);
  let nameX = 4;
  if (logo) {
    const lh = 7; const lw = Math.min(26, (logo.w / logo.h) * lh);
    doc.setFillColor(255, 255, 255); doc.roundedRect(2.5, 2, lw + 3, lh + 1, 1.2, 1.2, 'F');
    doc.addImage(logo.data, 'PNG', 4, 2.5, lw, lh);
    nameX = lw + 8;
  }
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(logo ? 9 : 10.5);
  doc.text(plain(card.company).slice(0, logo ? 26 : 34), nameX, 7.3);
  doc.setFontSize(6.5); doc.setFont('helvetica', 'normal'); doc.text('STAFF ID', W - 4, 7.3, { align: 'right' });

  const photo = await squarePhoto(card.photoData);
  if (photo) doc.addImage(photo, 'JPEG', 5, 16, 26, 26);
  else {
    doc.setFillColor(227, 235, 250); doc.circle(18, 29, 13, 'F');
    doc.setTextColor(...BLUE); doc.setFont('helvetica', 'bold'); doc.setFontSize(16);
    doc.text(plain(card.name).split(' ').map((w) => w[0]).slice(0, 2).join('').toUpperCase(), 18, 31.5, { align: 'center' });
  }
  doc.setTextColor(...INK); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text(doc.splitTextToSize(plain(card.name), 48).slice(0, 2), 35, 21);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(...MUTED);
  const role = String(card.role ?? '').replace(/^\w/, (c) => c.toUpperCase());
  doc.text(role, 35, 30);
  if (card.employeeNo) { doc.text('Employee no.', 35, 35.5); doc.setTextColor(...INK); doc.setFont('helvetica', 'bold'); doc.text(plain(card.employeeNo), 55, 35.5); }
  doc.setFont('helvetica', 'normal'); doc.setTextColor(...MUTED); doc.text('Valid until', 35, 40.5);
  doc.setTextColor(...INK); doc.setFont('helvetica', 'bold'); doc.text(card.expiresAt ? fmt(card.expiresAt) : 'Open-ended', 55, 40.5);
  doc.setFillColor(...BLUE); doc.rect(0, H - 3, W, 3, 'F');

  // Back.
  doc.addPage([H, W], 'landscape');
  doc.setFillColor(...BLUE); doc.rect(0, 0, W, 3, 'F');
  if (card.verifyUrl) {
    const qr = await QRCode.toDataURL(card.verifyUrl, { margin: 0, width: 400 });
    doc.addImage(qr, 'PNG', 5, 9, 32, 32);
  }
  doc.setTextColor(...INK); doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5);
  doc.text('Check this ID', 41, 12);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7); doc.setTextColor(...MUTED);
  doc.text(doc.splitTextToSize(`Scan the code with a phone camera: it shows whether ${plain(card.name)} works for ${plain(card.company)} and whether this ID is still valid.`, 40), 41, 16.5);
  doc.setTextColor(...INK); doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5);
  doc.text('If found, please return to', 41, 35);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7);
  doc.text(doc.splitTextToSize(`${plain(card.company)}${card.companyPhone ? ` · ${plain(card.companyPhone)}` : ''}`, 40), 41, 39);
  if (logo) { const lh = 5; const lw = Math.min(22, (logo.w / logo.h) * lh); doc.addImage(logo.data, 'PNG', 41, 42.5, lw, lh); }
  doc.setFontSize(5.8); doc.setTextColor(...MUTED);
  doc.text('This card remains company property and must be returned when employment ends.', W / 2, H - 4.5, { align: 'center' });

  const safe = plain(card.name).replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-') || 'staff';
  doc.save(`Staff-ID-${safe}.pdf`);
}
