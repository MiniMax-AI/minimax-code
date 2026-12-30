import type { RemoteDevice, RemoteDeviceSourceName } from './device-source.js';

/** Where a remote session was last found. Holds no session content. */
export interface RemoteSessionRoute {
  readonly source: RemoteDeviceSourceName;
  readonly deviceId: string;
  readonly name?: string;
  readonly host?: string;
  readonly resolvedAtMs: number;
}

const REMOTE_SESSION_ROUTE_CAPACITY = 2000;

/**
 * In-memory `source + session_id → device` routes, least recently used first
 * out. Never persisted: a Runtime restart starts empty and probes again.
 */
export class RemoteSessionRouteTable {
  private readonly routes = new Map<string, RemoteSessionRoute>();

  constructor(
    private readonly capacity = REMOTE_SESSION_ROUTE_CAPACITY,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.routes.size;
  }

  get(source: RemoteDeviceSourceName, sessionId: string): RemoteSessionRoute | undefined {
    const key = routeKey(source, sessionId);
    const route = this.routes.get(key);
    if (!route) return undefined;
    this.routes.delete(key);
    this.routes.set(key, route);
    return route;
  }

  set(source: RemoteDeviceSourceName, sessionId: string, device: RemoteDevice): void {
    const key = routeKey(source, sessionId);
    this.routes.delete(key);
    this.routes.set(key, {
      source,
      deviceId: device.deviceId,
      ...(device.name ? { name: device.name } : {}),
      ...(device.host ? { host: device.host } : {}),
      resolvedAtMs: this.now(),
    });
    while (this.routes.size > this.capacity) {
      const oldest = this.routes.keys().next().value;
      if (oldest === undefined) break;
      this.routes.delete(oldest);
    }
  }

  delete(source: RemoteDeviceSourceName, sessionId: string): void {
    this.routes.delete(routeKey(source, sessionId));
  }

  /** Drops every route to a device that was removed, disconnected or unbound. */
  deleteDevice(source: RemoteDeviceSourceName, deviceId: string): void {
    for (const [key, route] of this.routes) {
      if (route.source === source && route.deviceId === deviceId) this.routes.delete(key);
    }
  }

  /** Keeps only routes to devices that are currently present and available. */
  retainDevices(source: RemoteDeviceSourceName, available: ReadonlySet<string>): void {
    for (const [key, route] of this.routes) {
      if (route.source === source && !available.has(route.deviceId)) this.routes.delete(key);
    }
  }
}

function routeKey(source: RemoteDeviceSourceName, sessionId: string): string {
  return `${source}\u0000${sessionId}`;
}
