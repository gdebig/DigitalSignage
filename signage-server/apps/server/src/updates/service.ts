import type { UpdatesResponse } from '@signage/protocol';

export class UpdatesService {
  constructor(_releaseSigningKey?: string) {}

  /**
   * SV-18 / SF-10 / SK0-6:
   * Umpan pembaruan dinonaktifkan (mengembalikan null -> HTTP 204 No Content) hingga
   * artefak + tanda tangan minisign luring diimplementasikan di SK2-1.
   */
  getLatestUpdate(_platform: string): UpdatesResponse | null {
    return null;
  }
}
