<script setup lang="ts">
import type { ConnectionStatus } from '@kazie/event-bridge-client'

// The default matters: Vue would make a missing boolean `false`, and the host's own badge has no `hostOnline`.
withDefaults(defineProps<{ status: ConnectionStatus; hostOnline?: boolean | null }>(), { hostOnline: undefined })
</script>

<template>
  <span class="pill" :class="status === 'open' && hostOnline !== false ? 'ok' : 'bad'">
    <template v-if="status !== 'open'">{{ status === 'connecting' ? 'Connecting…' : 'Bridge offline' }}</template>
    <template v-else-if="hostOnline === false">Waiting for host…</template>
    <template v-else>Connected</template>
  </span>
</template>
