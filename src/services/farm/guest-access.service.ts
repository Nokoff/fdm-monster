import type { Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmLiveSettings } from "@/entities/farm-live-settings.entity";
import type { RoleName } from "@/constants/authorization.constants";
import {
  guestMayAccess,
  isGuestOnly,
  normalizeGuestPageAccess,
  type GuestPageAccess,
} from "@/constants/guest-access.constants";

/** Farm fork: the per-page guest access levels set under Settings > Guest access. */
export class GuestAccessService {
  private readonly settingsRepository: Repository<FarmLiveSettings>;
  private cached: GuestPageAccess | null = null;

  constructor(typeormService: TypeormService) {
    this.settingsRepository = typeormService.getDataSource().getRepository(FarmLiveSettings);
  }

  async getPageAccess(): Promise<GuestPageAccess> {
    if (this.cached) return this.cached;
    const settings = await this.settingsRepository.findOneBy({ id: 1 });
    this.cached = normalizeGuestPageAccess(settings?.guestPageAccess);
    return this.cached;
  }

  async setPageAccess(input: Partial<GuestPageAccess>): Promise<GuestPageAccess> {
    const access = normalizeGuestPageAccess({ ...(await this.getPageAccess()), ...input });
    const settings = (await this.settingsRepository.findOneBy({ id: 1 })) ?? this.settingsRepository.create({ id: 1 });
    settings.guestPageAccess = access;
    await this.settingsRepository.save(settings);
    this.cached = access;
    return access;
  }

  /** True when a guest-only caller may use this endpoint, given the pages opened to guests. */
  async allows(roles: RoleName[] | undefined, method: string, path: string): Promise<boolean> {
    if (!isGuestOnly(roles)) return false;
    return guestMayAccess(await this.getPageAccess(), method, path);
  }
}
