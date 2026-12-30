<script setup lang="ts">
/**
 * Story harness: a self-contained game room on an in-memory bridge.
 * Everything rendered inside (Host/Board/Player views) connects to it instead of a real bridge.
 */
import { MemoryHub } from '@kazie/event-bridge-client/memory'
import { onUnmounted } from 'vue'
import { HostController, hostStorageKey } from '@/game/hostController'
import { roomTopic } from '@/game/roomCode'
import { provideBridge } from '@/net/useBridge'
import { provideStorages } from '@/storage'
import { startBot, type BotOptions } from './bots'
import { MemoryStorage } from './memoryStorage'
import { DEMO_ROOM, PLAYERS, scenarios, type Scenario, type ScenarioName } from './scenarios'

const props = withDefaults(
  defineProps<{
    scenario: ScenarioName
    /** Run a host without UI (for Board/Player stories). Turn off when the HostView itself is rendered. */
    headlessHost?: boolean
    /** Player ids simulated by bots. */
    bots?: string[]
    botOptions?: BotOptions
  }>(),
  { headlessHost: true, bots: () => [] },
)

const hub = new MemoryHub()
provideBridge(() => hub.createClient())

const { state, live = [] }: Scenario = scenarios[props.scenario]()
const hostStorage = new MemoryStorage()
hostStorage.setItem(hostStorageKey(DEMO_ROOM), JSON.stringify(state))
provideStorages({ local: hostStorage, session: new MemoryStorage() })

const cleanups: (() => void)[] = []

if (props.headlessHost) {
  const bridge = hub.createClient()
  const host = new HostController({ bridge, roomCode: DEMO_ROOM, storage: hostStorage })
  host.start()
  // Give the screens a moment to mount and subscribe, so that they see it happen.
  const timer = setTimeout(() => live.forEach((action) => host.dispatch(action)), 50)
  cleanups.push(() => clearTimeout(timer), () => host.stop(), () => bridge.close())
}

for (const { id, name } of PLAYERS) {
  if (props.bots.includes(id)) {
    cleanups.push(startBot(hub, DEMO_ROOM, id, name, props.botOptions))
    continue
  }
  // Players without a phone in the story show as connected too.
  const bridge = hub.createClient()
  bridge.join(roomTopic(DEMO_ROOM), { id })
  cleanups.push(() => bridge.close())
}

onUnmounted(() => cleanups.forEach((fn) => fn()))
</script>

<template>
  <slot :room="DEMO_ROOM" />
</template>
