import { BridgeClient, type Bridge } from '@kazie/event-bridge-client'
import { inject, onScopeDispose, provide, type InjectionKey } from 'vue'

const CREATE_BRIDGE: InjectionKey<() => Bridge> = Symbol('createBridge')

/** Lets a parent (e.g. a story) give every component below it another bridge, like an in-memory one. */
export function provideBridge(create: () => Bridge): void {
  provide(CREATE_BRIDGE, create)
}

/** A bridge connection that lives as long as the calling component. */
export function useBridge(): Bridge {
  const create = inject(CREATE_BRIDGE, () => new BridgeClient(defaultBridgeUrl()), false)
  const bridge = create()
  onScopeDispose(() => bridge.close())
  return bridge
}

/** Bridge URL from VITE_BRIDGE_URL, defaulting to port 8080 on the host serving the page (handy on a LAN). */
function defaultBridgeUrl(): string {
  const configured = import.meta.env.VITE_BRIDGE_URL as string | undefined
  if (configured) return configured
  const secure = location.protocol === 'https:'
  return `${secure ? 'wss' : 'ws'}://${location.hostname}:8080/ws`
}
