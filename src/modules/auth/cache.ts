import type { Redis } from 'ioredis';
import type { DelegationPolicyDto } from '../organization/delegation.js';
import type { ClockInReminderStatus } from '../attendance/clock-in-reminder.js';

export interface UserProfileResponse {
  id: string;
  loginId: string;
  loginIdType: string;
  status: string;
  displayName: string;
  employeeId: string | null;
  employeeCode: string | null;
  designation: string | null;
  tradeCategory: string | null;
  contactPhone: string | null;
  contactEmail: string | null;
  joiningDate: string | null;
  company: {
    id: string;
    code: string;
    name: string;
    isPlatform: boolean;
  } | null;
  role: string | null;
  roleName?: string | null;
  functionalCategory?: string | null;
  functionalRoleKey?: string | null;
  primaryDepartment?: {
    departmentId: string;
    departmentCode: string;
    departmentName: string;
    category?: string | null;
    categoryLabel?: string | null;
    scopeType?: string | null;
    projectId?: string | null;
    siteId?: string | null;
  } | null;
  roles: string[];
  permissions: string[];
  isCompanyScoped?: boolean;
  delegations?: DelegationPolicyDto;
  operations?: string[];
  clockInReminder?: ClockInReminderStatus;
  assignments: {
    id: string;
    roleKey: string;
    roleName: string;
    scopeType: string;
    headOfficeId?: string | null;
    headOfficeName?: string | null;
    projectId?: string | null;
    projectName?: string | null;
    siteId?: string | null;
    siteName?: string | null;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
  }[];
  departments: {
    departmentId: string;
    departmentCode: string;
    departmentName: string;
    category?: string | null;
    categoryLabel?: string | null;
    scopeType?: string | null;
    projectId?: string | null;
    siteId?: string | null;
    isPrimary: boolean;
    headOfficeId?: string | null;
    headOfficeName?: string | null;
  }[];
  documents?: {
    id: string;
    documentType: string;
    title: string;
    documentNumber: string | null;
    issuingAuthority: string | null;
    issueDate: string | null;
    expiryDate: string | null;
    verificationStatus: string;
    verifiedAt: string | null;
    rejectionReason: string | null;
    createdAt: string;
    file: {
      id: string;
      fileName: string;
      contentType: string | null;
      sizeBytes: number | null;
      status: string;
    } | null;
  }[];
}

export interface UserProfileCache {
  get(principalId: string, companyId?: string): Promise<UserProfileResponse | null>;
  set(principalId: string, data: UserProfileResponse, companyId?: string): Promise<void>;
  invalidate(principalId: string): Promise<void>;
}

export class InMemoryUserProfileCache implements UserProfileCache {
  private readonly store = new Map<string, { data: UserProfileResponse; expiresAt: number }>();
  private readonly gen = new Map<string, number>();

  constructor(private readonly ttlSeconds = 900) {}

  async get(principalId: string, companyId?: string): Promise<UserProfileResponse | null> {
    const g = this.gen.get(principalId) ?? 0;
    const key = `${principalId}:${g}:${companyId ?? 'default'}`;
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.data;
  }

  async set(principalId: string, data: UserProfileResponse, companyId?: string): Promise<void> {
    const g = this.gen.get(principalId) ?? 0;
    const key = `${principalId}:${g}:${companyId ?? 'default'}`;
    this.store.set(key, { data, expiresAt: Date.now() + this.ttlSeconds * 1000 });
  }

  async invalidate(principalId: string): Promise<void> {
    const g = this.gen.get(principalId) ?? 0;
    this.gen.set(principalId, g + 1);
  }
}

export class RedisUserProfileCache implements UserProfileCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds = 900,
  ) {}

  async get(principalId: string, companyId?: string): Promise<UserProfileResponse | null> {
    try {
      const gen = (await this.redis.get(`auth:me:gen:${principalId}`)) ?? '0';
      const raw = await this.redis.get(
        `auth:me:data:${principalId}:${gen}:${companyId ?? 'default'}`,
      );
      if (!raw) return null;
      return JSON.parse(raw) as UserProfileResponse;
    } catch {
      return null;
    }
  }

  async set(principalId: string, data: UserProfileResponse, companyId?: string): Promise<void> {
    try {
      const gen = (await this.redis.get(`auth:me:gen:${principalId}`)) ?? '0';
      const key = `auth:me:data:${principalId}:${gen}:${companyId ?? 'default'}`;
      await this.redis.set(key, JSON.stringify(data), 'EX', this.ttlSeconds);
    } catch {
      // Fail-safe
    }
  }

  async invalidate(principalId: string): Promise<void> {
    try {
      await this.redis.incr(`auth:me:gen:${principalId}`);
    } catch {
      // Fail-safe
    }
  }
}
