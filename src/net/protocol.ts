import { z } from 'zod'
import { REACTIONS } from '@/game/reactions'
import type { PublicState } from '@/game/types'

export const PROTOCOL_VERSION = 10

const id = z.string().min(1).max(64)
const base = { v: z.literal(PROTOCOL_VERSION) }

export const MessageSchema = z.discriminatedUnion('type', [
  // Host → everyone
  z.object({ ...base, type: z.literal('buzzers_open'), from: z.literal('host'), clueId: z.string(), attempt: z.number().int() }),
  // Players → host
  z.object({ ...base, type: z.literal('join'), from: z.literal('player'), playerId: id, name: z.string().max(64) }),
  z.object({
    ...base,
    type: z.literal('buzz'),
    from: z.literal('player'),
    playerId: id,
    clueId: z.string(),
    attempt: z.number().int(),
    /** Left out by the big button. */
    emoji: z.number().int().min(0).max(8).optional(),
  }),
  z.object({
    ...base,
    type: z.literal('wager'),
    from: z.literal('player'),
    playerId: id,
    kind: z.enum(['daily', 'final']),
    amount: z.number(),
  }),
  z.object({ ...base, type: z.literal('final_answer'), from: z.literal('player'), playerId: id, text: z.string().max(500) }),
  z.object({
    ...base,
    type: z.literal('clue_answer'),
    from: z.literal('player'),
    playerId: id,
    clueId: z.string(),
    /** An all-play answer, or a closest guess. */
    text: z.string().max(500).optional(),
    number: z.number().optional(),
  }),
  // Players → board screens (the host ignores these).
  z.object({
    ...base,
    type: z.literal('react'),
    from: z.literal('player'),
    playerId: id,
    emoji: z.number().int().min(0).max(REACTIONS.length - 1),
  }),
])

export type Message = z.infer<typeof MessageSchema>

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** A message without the version field, which `encode` adds. */
export type OutgoingMessage = DistributiveOmit<Message, 'v'>

export function encode(message: OutgoingMessage): Record<string, unknown> {
  return { v: PROTOCOL_VERSION, ...message }
}

export function decode(data: unknown): Message | null {
  const result = MessageSchema.safeParse(data)
  return result.success ? result.data : null
}

/** What the host shares as the room's state. */
const SharedStateSchema = z.looseObject({ ...base, phase: z.string() })

export function encodeState(state: PublicState): Record<string, unknown> {
  return { v: PROTOCOL_VERSION, ...state }
}

/** `null` when there's none yet, or when it's from another version of the app. */
export function decodeState(data: unknown): PublicState | null {
  const result = SharedStateSchema.safeParse(data)
  return result.success ? (result.data as unknown as PublicState) : null
}
