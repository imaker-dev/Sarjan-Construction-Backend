export interface OnboardingMissingItem {
  key: string;
  label: string;
  category: 'DOCUMENT' | 'PROFILE' | 'TAX' | 'CONTRACT' | 'COMPLIANCE' | 'BANK';
}

export interface OnboardingStatus {
  onboardingPendingCount: number;
  onboardingMissing: OnboardingMissingItem[];
}

const ID_PROOF_TYPES = ['AADHAAR', 'PAN', 'VOTER_ID', 'PASSPORT', 'DRIVING_LICENSE'] as const;

export function evaluateLabourOnboarding(params: {
  contactPhone: string | null | undefined;
  emergencyContactName?: string | null | undefined;
  emergencyContactPhone?: string | null | undefined;
  fitnessStatus?: string | null | undefined;
  documentTypes: ReadonlySet<string>;
}): OnboardingStatus {
  const missing: OnboardingMissingItem[] = [];

  if (!params.documentTypes.has('PHOTO')) {
    missing.push({ key: 'PHOTO', label: 'Profile Photo', category: 'DOCUMENT' });
  }
  if (!params.contactPhone || params.contactPhone.trim().length === 0) {
    missing.push({ key: 'CONTACT_PHONE', label: 'Contact Phone', category: 'PROFILE' });
  }
  if (
    !params.emergencyContactName ||
    params.emergencyContactName.trim().length === 0 ||
    !params.emergencyContactPhone ||
    params.emergencyContactPhone.trim().length === 0
  ) {
    missing.push({ key: 'EMERGENCY_CONTACT', label: 'Emergency Contact', category: 'PROFILE' });
  }
  if (!ID_PROOF_TYPES.some((t) => params.documentTypes.has(t))) {
    missing.push({
      key: 'ID_PROOF',
      label: 'ID Proof (Aadhaar / PAN / Voter ID)',
      category: 'DOCUMENT',
    });
  }
  const normalizedFitness = params.fitnessStatus?.trim().toUpperCase() ?? '';
  const hasValidFitness =
    normalizedFitness.length > 0 && normalizedFitness !== 'UNFIT';
  if (
    !params.documentTypes.has('FITNESS_CERTIFICATE') &&
    !params.documentTypes.has('BANK_DETAILS') &&
    !hasValidFitness
  ) {
    missing.push({
      key: 'FITNESS_OR_BANK',
      label: 'Fitness Certificate or Bank Details',
      category: 'DOCUMENT',
    });
  }

  return {
    onboardingPendingCount: missing.length,
    onboardingMissing: missing,
  };
}

export function getVerifiedContractorDocTypes(
  docs: readonly {
    documentType: string;
    verificationStatus?: string | null;
    expiryDate?: Date | null;
    createdAt?: Date;
  }[],
  now: Date = new Date(),
): Set<string> {
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const sorted = [...docs].sort(
    (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
  );
  const seen = new Set<string>();
  const verified = new Set<string>();
  for (const doc of sorted) {
    if (seen.has(doc.documentType)) continue;
    seen.add(doc.documentType);
    if (doc.verificationStatus !== 'VERIFIED') continue;
    if (doc.expiryDate != null && doc.expiryDate.getTime() < todayUtcMs) continue;
    verified.add(doc.documentType);
  }
  return verified;
}

export function evaluateContractorOnboarding(
  contractor: {
    contactPhone?: string | null;
    contactEmail?: string | null;
    address?: string | null;
    gstNumber?: string | null;
    panNumber?: string | null;
    workOrderRef?: string | null;
    labourLicenceNo?: string | null;
    labourLicenceValidUntil?: Date | null;
    wcPolicyNo?: string | null;
    wcPolicyValidUntil?: Date | null;
    bankAccountName?: string | null;
    bankAccountNo?: string | null;
    bankIfscCode?: string | null;
  },
  now: Date = new Date(),
  verifiedDocTypes?: ReadonlySet<string>,
): OnboardingStatus {
  const missing: OnboardingMissingItem[] = [];
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const isExpired = (d: Date | null | undefined): boolean =>
    d == null || d.getTime() < todayUtcMs;

  if (!contractor.contactPhone?.trim()) {
    missing.push({ key: 'CONTACT_PHONE', label: 'Contact Phone', category: 'PROFILE' });
  }
  if (!contractor.contactEmail?.trim()) {
    missing.push({ key: 'CONTACT_EMAIL', label: 'Contact Email', category: 'PROFILE' });
  }
  if (!contractor.address?.trim()) {
    missing.push({ key: 'ADDRESS', label: 'Office / Site Address', category: 'PROFILE' });
  }
  if (!contractor.gstNumber?.trim() && !verifiedDocTypes?.has('GST_CERTIFICATE')) {
    missing.push({ key: 'GST_NUMBER', label: 'GSTIN', category: 'TAX' });
  }
  if (!contractor.panNumber?.trim() && !verifiedDocTypes?.has('PAN_CARD')) {
    missing.push({ key: 'PAN_NUMBER', label: 'PAN Number', category: 'TAX' });
  }
  if (!contractor.workOrderRef?.trim()) {
    missing.push({ key: 'WORK_ORDER_REF', label: 'Work Order Reference', category: 'CONTRACT' });
  }
  if (
    (!contractor.labourLicenceNo?.trim() ||
      isExpired(contractor.labourLicenceValidUntil)) &&
    !verifiedDocTypes?.has('LABOUR_LICENCE')
  ) {
    missing.push({
      key: 'LABOUR_LICENCE',
      label: 'Labour Licence & Validity',
      category: 'COMPLIANCE',
    });
  }
  if (
    (!contractor.wcPolicyNo?.trim() ||
      isExpired(contractor.wcPolicyValidUntil)) &&
    !verifiedDocTypes?.has('WC_POLICY')
  ) {
    missing.push({
      key: 'WC_POLICY',
      label: 'WC Insurance Policy & Validity',
      category: 'COMPLIANCE',
    });
  }
  if (
    (!contractor.bankAccountName?.trim() ||
      !contractor.bankAccountNo?.trim() ||
      !contractor.bankIfscCode?.trim()) &&
    !verifiedDocTypes?.has('BANK_PROOF')
  ) {
    missing.push({ key: 'BANK_DETAILS', label: 'Bank Account & IFSC', category: 'BANK' });
  }

  return {
    onboardingPendingCount: missing.length,
    onboardingMissing: missing,
  };
}
