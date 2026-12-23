import { LicenseRecord, LicenseStatus, MemberRecord } from './license-types';
import { AuditActor, getLicenseRepository } from './storage';

/**
 * Thin async delegation facade over the configured LicenseRepository.
 * Eliminates duplicate JSON storage code and ensures all mutations go
 * through either SupabaseLicenseRepository (production) or the hardened
 * JsonLicenseRepository (local dev/test only).
 */
class LicenseStoreFacade {
  public async createLicense(record: LicenseRecord, actor?: AuditActor): Promise<LicenseRecord> {
    return getLicenseRepository().createLicense(record, actor);
  }

  public async getByLicenseId(licenseId: string): Promise<LicenseRecord | null> {
    return getLicenseRepository().getLicenseById(licenseId);
  }

  public async getLicensesByIds(licenseIds: string[]): Promise<LicenseRecord[]> {
    return getLicenseRepository().getLicensesByIds(licenseIds);
  }

  public async getByKeyHash(keyHash: string): Promise<LicenseRecord | null> {
    return getLicenseRepository().getLicenseByKeyHash(keyHash);
  }

  public async getAllLicenses(): Promise<LicenseRecord[]> {
    return getLicenseRepository().getAllLicenses();
  }

  public async atomicActivate(
    licenseKeyHash: string,
    deviceFingerprint: string,
    actor?: AuditActor
  ): Promise<{ success: boolean; record: LicenseRecord | null; error?: string }> {
    return getLicenseRepository().activateLicenseAtomic(licenseKeyHash, deviceFingerprint, actor);
  }

  public async updateStatus(
    licenseId: string,
    status: LicenseStatus,
    actor?: AuditActor
  ): Promise<LicenseRecord | null> {
    if (status === 'EXPIRED') {
      return this.getByLicenseId(licenseId);
    }
    return getLicenseRepository().setLicenseStatus(licenseId, status, actor);
  }

  public async resetDeviceActivation(licenseId: string, actor?: AuditActor): Promise<LicenseRecord | null> {
    return getLicenseRepository().resetDeviceBinding(licenseId, actor);
  }

  public async getMemberByEmail(email: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByEmail(email);
  }

  public async getMemberByUsername(username: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByUsername(username);
  }

  public async getMemberByIdentifier(identifier: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberByIdentifier(identifier);
  }

  public async getMemberById(memberId: string): Promise<MemberRecord | null> {
    return getLicenseRepository().getMemberById(memberId);
  }

  public async getAllMembers(): Promise<MemberRecord[]> {
    return getLicenseRepository().getAllMembers();
  }

  public async assignLicenseToMember(
    memberId: string,
    licenseId: string | null,
    actor?: AuditActor
  ): Promise<MemberRecord | null> {
    const res = await getLicenseRepository().assignLicenseAtomic(memberId, licenseId, actor);
    return res.success && res.member ? res.member : null;
  }

  public async updateMemberPassword(
    memberId: string,
    passwordHash: string,
    mustChangePassword = false,
    actor?: AuditActor
  ): Promise<MemberRecord | null> {
    return getLicenseRepository().updateMemberPassword(memberId, passwordHash, mustChangePassword, actor);
  }

  public async updateLastLogin(memberId: string): Promise<MemberRecord | null> {
    return getLicenseRepository().updateLastLogin(memberId);
  }

  public async deleteMember(memberId: string, actor?: AuditActor): Promise<boolean> {
    return getLicenseRepository().deleteMember(memberId, actor);
  }
}

export const licenseStore = new LicenseStoreFacade();
