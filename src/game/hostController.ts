import type { Bridge, Room } from '@kazie/event-bridge-client'
import { shallowRef, type ShallowRef } from 'vue'
import { decode, encode, encodeState } from '@/net/protocol'
import { buzzWindowId, createGame, reduce, type Action } from './engine'
import { toPublicState } from './publicView'
import { pauseReveal } from './reveal'
import { HOST_ID, roomTopic } from './roomCode'
import { LOCKOUT_CHOICES, normalizeSettings } from './settings'
import type { CurrentClue, GameState } from './types'

/** How long to wait before sharing the state again after the bridge refused it, or someone replaced it. */
const RETRY_MS = 3000
const HISTORY_LIMIT = 50

export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface HostControllerOptions {
  bridge: Bridge
  roomCode: string
  storage?: KeyValueStorage | null
}

/**
 * Buzzers can't stay opening or open when the host steps back (undo) or reloads: the `buzzers_open` echo
 * already came or never will, and buzzes may have raced it. Close them so the host reopens explicitly.
 */
function settleBuzzers(s: GameState): GameState {
  if (s.current?.status === 'opening' || s.current?.status === 'open') s.current.status = 'closed'
  if (s.practice) s.practice.status = 'reading'
  return s
}

/** Goes with `settleBuzzers`, but needs the bridge's clock, which a restored game only has once the room is ready. */
function pauseClosedReveal(s: GameState, now: number) {
  if (s.current?.status === 'closed') pauseReveal(s.current.reveal, now)
}

/**
 * Undo never refunds a false start: it came from a player, not from the host, and their phone already showed
 * what it cost. Penalties (and lockouts on the same clue) taken since `previous` are carried over into it.
 * Undoing all the way back to the lobby drops them, like the rest of that game.
 */
function keepFalseStarts(current: GameState, previous: GameState): GameState {
  if (previous.phase === 'lobby') return previous
  const known = new Set(previous.falseStarts.map((f) => f.seq))
  for (const f of current.falseStarts) {
    if (known.has(f.seq)) continue
    previous.falseStarts.push(f)
    const player = previous.players.find((p) => p.id === f.playerId)
    if (player) player.score -= f.points
  }
  if (previous.current && previous.current.id === current.current?.id) {
    Object.assign(previous.current.lockedUntil, current.current.lockedUntil)
  }
  if (previous.practice && current.practice) Object.assign(previous.practice.lockedUntil, current.practice.lockedUntil)
  return previous
}

export function hostStorageKey(roomCode: string): string {
  return `ldtg:host:${roomCode}`
}

/**
 * The host tab is the game server: it owns the full GameState (answers included), applies player intents
 * received through the bridge, persists itself to storage and shares a public version as the room's state.
 */
export class HostController {
  readonly state: ShallowRef<GameState>
  readonly canUndo = shallowRef(false)
  /** Everyone in the bridge's room, players by their id. */
  readonly online = shallowRef<ReadonlySet<string>>(new Set())
  private history: GameState[] = []
  private readonly bridge: Bridge
  private readonly topic: string
  private readonly storage: KeyValueStorage | null
  private room: Room | null = null
  private offStatus: (() => void) | null = null
  /** To leave `online` alone when only the state has changed: the whole host view depends on it. */
  private lastMembers: Room['members'] = []
  private wasReady = false
  /** The state we last shared, as JSON. */
  private shared = ''
  private retry: ReturnType<typeof setTimeout> | undefined

  constructor(options: HostControllerOptions) {
    this.bridge = options.bridge
    this.topic = roomTopic(options.roomCode)
    this.storage = options.storage ?? null
    this.state = shallowRef(this.restore(options.roomCode) ?? createGame(options.roomCode))
  }

  start(): void {
    const room = this.bridge.join(this.topic, { id: HOST_ID })
    this.room = room
    room.onMessage((data, seq) => this.receive(data, seq))
    room.onChange(() => this.follow(room))
    // Only for a new connection: when we merely slept, `ready` changes too, but nothing got lost.
    this.offStatus = this.bridge.onStatus((status) => {
      if (status === 'open') this.apply({ type: 'reconnected', now: this.now() })
    })
    room.onStateRefused(() => this.shareLater())
  }

  stop(): void {
    clearTimeout(this.retry)
    this.retry = undefined
    this.offStatus?.()
    this.offStatus = null
    this.room?.leave()
    this.room = null
    this.wasReady = false
  }

  /** Applies a host action. Returns whether anything changed. */
  dispatch(action: Action, options: { undoable?: boolean } = {}): boolean {
    const before = this.state.value
    const after = reduce(before, action)
    if (after === before) return false
    if (options.undoable ?? true) {
      this.history.push(before)
      if (this.history.length > HISTORY_LIMIT) this.history.shift()
      this.canUndo.value = true
    }
    this.commit(after)
    const opened = after.buzzRound !== before.buzzRound ? buzzWindowId(after) : null
    if (opened) {
      // Buzzers only count as open once this message comes back from the bridge with its seq;
      // buzzes with a higher seq on the same topic are guaranteed to have been sent after it.
      // Volatile: an old one would only confuse after a reconnect.
      this.room?.send(encode({ type: 'buzzers_open', from: 'host', clueId: opened, attempt: after.buzzRound }), { volatile: true })
    }
    return true
  }

  undo(): void {
    const popped = this.history.pop()
    this.canUndo.value = this.history.length > 0
    if (!popped) return
    const previous = keepFalseStarts(this.state.value, settleBuzzers(structuredClone(popped)))
    pauseClosedReveal(previous, this.now())
    // Players remember which attempts they buzzed in, so the next opening must not reuse a number.
    previous.buzzRound = this.state.value.buzzRound
    this.commit(previous)
  }

  /** Forgets the persisted game for this room. */
  clearSaved(): void {
    this.storage?.removeItem(hostStorageKey(this.state.value.roomCode))
  }

  private commit(next: GameState) {
    this.state.value = next
    this.persist()
    this.share()
  }

  private follow(room: Room) {
    if (room.members !== this.lastMembers) {
      this.lastMembers = room.members
      this.online.value = new Set(room.members.map((member) => member.id))
    }
    const isBack = room.ready && !this.wasReady
    this.wasReady = room.ready
    // Whatever state the room has, ours is the right one.
    if (isBack) {
      const state = structuredClone(this.state.value)
      pauseClosedReveal(state, this.now())
      this.commit(state)
    } else if (room.ready && !room.pending && JSON.stringify(room.state) !== this.shared) {
      // Not at once, or two host tabs would outdo each other without end.
      this.shareLater()
    }
  }

  private receive(data: unknown, seq: number) {
    const message = decode(data)
    if (!message) return
    const now = this.now()
    switch (message.type) {
      case 'buzzers_open':
        this.apply({ type: 'buzzersOpened', clueId: message.clueId, attempt: message.attempt, seq, now })
        return
      case 'join':
        this.apply({ type: 'playerJoined', id: message.playerId, name: message.name })
        return
      case 'buzz':
        this.apply({
          type: 'buzz',
          playerId: message.playerId,
          clueId: message.clueId,
          attempt: message.attempt,
          seq,
          emoji: message.emoji,
          now,
        })
        return
      case 'wager':
        this.apply(
          message.kind === 'daily'
            ? { type: 'setDdWager', id: message.playerId, amount: message.amount }
            : { type: 'setFinalWager', id: message.playerId, amount: message.amount },
        )
        return
      case 'final_answer':
        this.apply({ type: 'setFinalAnswer', id: message.playerId, text: message.text, now })
        return
      case 'clue_answer':
        this.apply({ type: 'setClueAnswer', id: message.playerId, clueId: message.clueId, text: message.text, number: message.number, now })
        return
      case 'react':
        return
    }
  }

  /** Applies an action caused by a remote message; these are never undo steps of their own. */
  private apply(action: Action) {
    const after = reduce(this.state.value, action)
    if (after !== this.state.value) this.commit(after)
  }

  /** Nothing to do while the room isn't ready: `follow` shares the state once it is. */
  private share() {
    if (!this.room?.ready) return
    const state = encodeState(toPublicState(this.state.value))
    this.shared = JSON.stringify(state)
    this.room.setState(state)
  }

  private shareLater() {
    this.retry ??= setTimeout(() => {
      this.retry = undefined
      this.share()
    }, RETRY_MS)
  }

  /** The bridge's clock, which every screen shares. */
  private now(): number {
    return this.bridge.now()
  }

  private persist() {
    try {
      this.storage?.setItem(hostStorageKey(this.state.value.roomCode), JSON.stringify(this.state.value))
    } catch {
      // Storage full or unavailable; the game still works, it just can't be resumed after a reload.
    }
  }

  private restore(roomCode: string): GameState | null {
    try {
      const raw = this.storage?.getItem(hostStorageKey(roomCode))
      if (!raw) return null
      const saved = JSON.parse(raw) as GameState & { emojiOnPhones?: boolean }
      if (saved.roomCode !== roomCode) return null
      // Games saved before the intro, the game-wide buzz counter and game settings existed.
      saved.practice ??= null
      saved.buzzRound ??= saved.current?.attempt ?? 0
      // Those games all used the emoji pad, with a 200 ms block: keep them as close to that as the choices allow.
      saved.settings = normalizeSettings(
        saved.settings ?? { buzzStyle: 'emoji', emojiOnPhones: saved.emojiOnPhones ?? false, lockoutMs: LOCKOUT_CHOICES[0] },
      )
      delete saved.emojiOnPhones
      saved.falseStarts ??= []
      saved.history ??= []
      saved.tiebreak ??= null
      saved.categoriesShown ??= null
      saved.pause ??= null
      if (saved.current) {
        // Saved before blur reveals, buzz times, the answer timer and clue kinds.
        const defaults: Partial<CurrentClue> = {
          reveal: null,
          openedAt: null,
          buzzOrder: [],
          attempts: [],
          photoFinish: null,
          answerEndsAt: null,
          kind: 'buzz',
          answers: {},
          marks: {},
        }
        saved.current = { ...defaults, ...saved.current }
        saved.current.lockedUntil ??= {}
      }
      if (saved.practice) saved.practice.lockedUntil ??= {}
      // Buzzes that raced a reload are gone.
      return settleBuzzers(saved)
    } catch {
      return null
    }
  }
}
