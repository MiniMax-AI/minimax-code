import type { SidebarSectionsServiceOptions } from './contracts.js';
import { SidebarSectionsService } from './sidebar-sections.service.js';

/**
 * One sections owner per data directory. It is created once by the sidebar
 * tools owner so every Turn shares the same serialized write lane.
 */
export function initializeSidebarSections(
  options: SidebarSectionsServiceOptions,
): SidebarSectionsService {
  return new SidebarSectionsService(options);
}
