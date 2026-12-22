import {
  exportArchitecture,
  type ArchitectureApplication,
  type ArchitectureSchema,
} from "./architecture";
import { claimName, definitionSite } from "./definition-site";
import type { AnyService } from "./service";

/** The services every `Brick.Service` adds to, by name. */
export class ServiceRegistry {
  private _revision = 0;
  private services = new Map<string, AnyService>();
  private sites = new Map<string, string | undefined>();

  /** Changes whenever a definition does, so what was built from them (OpenAPI, the architecture) is rebuilt. */
  get revision(): number {
    return this._revision;
  }

  touch(): void {
    this._revision++;
  }

  /** @throws When a different file already registered a service with this name. */
  register(service: AnyService, site = definitionSite()): void {
    claimName(this.sites, `service "${service.name}"`, service.name, site);
    this.services.set(service.name, service);
    this.touch();
  }

  get(name: string): AnyService | undefined {
    return this.services.get(name);
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  list(): AnyService[] {
    return [...this.services.values()];
  }

  /**
   * The architecture of an app (`app.definition`): its mounted routes. Without
   * one, every registered service with its default routes under `/api`.
   */
  exportArchitecture(
    application?: ArchitectureApplication,
  ): ArchitectureSchema {
    return exportArchitecture(application ?? { services: this.list() });
  }
}

let globalRegistry = new ServiceRegistry();

/**
 * The registry every `Brick.Service` adds to: `Brick.App()` serves its services
 * when it is given none, and `useService` finds services by name in it.
 *
 * @returns The current global registry.
 */
export function getGlobalRegistry(): ServiceRegistry {
  return globalRegistry;
}

/**
 * Start over with an empty global registry. For tests, which define the same
 * services again in each case; an application never needs it.
 */
export function resetGlobalRegistry(): void {
  globalRegistry = new ServiceRegistry();
}
